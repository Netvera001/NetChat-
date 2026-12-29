let messagesUnsubscribe = null;
const expandedMessageLengths = new Map();
let replyingToMessage = null;

import { app, auth, isLinkedMode, activeAccountKey } from "./firebase-core.js";   // single shared Firebase app + Auth instance
import { LIMITS, validateMediaSelection, selectionCap, describeCounts, thumbFor, releaseThumbs, runPool, uploadCache, gridUrl, kindOfFile, prepareImageForUpload, mimeFor } from "./netchat-media.js";
import { segmentedRing, previewTile, floatReaction, skeletonRows } from "./netchat-status-ui.js";   // Status v2 shared view helpers
import { outbox, cacheMedia, clearMedia } from "./netchat-offline.js";
import "./netchat-timer.js";   // media selection / thumbnails / upload pool
import { bootLinkedSession, rememberPrimary, upsertAccount, abandonLinkedAccount } from "./netchat-devices-core.js";   // linked devices / multi-account (Feature 6)
import { getAnalytics } from "https://www.gstatic.com/firebasejs/12.19.0/firebase-analytics.js";
import {
  getFirestore,
  collection,
  addDoc,
  onSnapshot,
  serverTimestamp,
  query,
  where,
  orderBy,
  doc,
  getDoc,
  updateDoc,
  getDocFromCache,
  limitToLast,
  getDocsFromCache,
  disableNetwork,
  enableNetwork,
  getDocs,
  setDoc,
  increment,
  arrayUnion,
  arrayRemove,
  deleteDoc,
  deleteField,
  writeBatch,
  limit
} from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";

import {
  getDatabase,
  ref,
  set,
  onValue,
  onDisconnect,
  serverTimestamp as rtdbServerTimestamp
} from "https://www.gstatic.com/firebasejs/12.19.0/firebase-database.js";

import { onAuthStateChanged, signOut, reload } from "https://www.gstatic.com/firebasejs/12.19.0/firebase-auth.js";

// Global Window Bindings
window.netChatUpdateDoc = updateDoc;
window.netChatDoc = doc;
window.netChatQuery = query;
window.netChatWhere = where;
window.netChatCollection = collection;
window.netChatGetDocs = getDocs;
window.signOut = signOut;

// Track Active Chat State Globally
let activeTargetUser = null;
let activeConversationId = null;
let activeChatData = null;
const senderProfileCache = new Map();
window.__ncNames = { get: (uid) => senderProfileCache.get(uid)?.userFullname || (activeTargetUser?.uid === uid ? activeTargetUser.userFullname : "") || "" };

function createConversationId(userA, userB) {
  return [userA, userB].sort().join("_");
}

function isChatMutedForUser(chatData, uid = window.netChatAuthUser?.uid) {
  if (!uid || !chatData) return false;
  const listed = Array.isArray(chatData.mutedBy) && chatData.mutedBy.includes(uid);
  if (!listed) return false;
  const until = chatData.muteUntil?.[uid];
  if (until == null) return true; // null means muted indefinitely
  const untilMs = until?.toMillis ? until.toMillis() : new Date(until).getTime();
  return Number.isFinite(untilMs) && untilMs > Date.now();
}
window.netChatIsChatMuted = isChatMutedForUser;

// Live privacy for people on screen: photo choice, contact status and blocking in either direction.
const peerState = new Map();
const peerBlocked = (uid) => { const p = peerState.get(uid); return !!(p?.iBlocked || p?.theyBlocked); };
function watchPeer(uid) {
  const me = window.netChatAuthUser?.uid;
  if (!me || !uid || uid === me || peerState.has(uid)) return;
  const state = {};
  peerState.set(uid, state);
  const changed = (key, value) => {
    if (state[key] === value) return;
    const was = state[key];
    state[key] = value;
    senderProfileCache.delete(uid);
    window.dispatchEvent(new CustomEvent("netchat:peer-changed", { detail: { uid, key, was } }));
  };
  const watch = (ref, onData) => onSnapshot(ref, onData, (error) => console.warn("Privacy listener failed:", error.code));
  watch(doc(window.netChatDB, "user", uid), (snap) => {
    const d = snap.data() || {};
    state.user = snap.exists() ? d : null;
    changed("pfp", d.privacy?.pfp || "Everyone");
    changed("lastSeen", d.privacy?.lastSeen || "Everyone");
    changed("photo", d.profileImage || "");
  });
  watch(doc(window.netChatDB, "user", uid, "contacts", me), (snap) => changed("contact", snap.exists()));
  watch(doc(window.netChatDB, "user", uid, "blockedUsers", me), (snap) => changed("theyBlocked", snap.exists()));
  watch(doc(window.netChatDB, "user", me, "blockedUsers", uid), (snap) => changed("iBlocked", snap.exists()));
}

// Statuses are hidden both ways while either person has blocked the other.
async function blockedEitherWay(uid) {
  watchPeer(uid);
  const me = window.netChatAuthUser.uid;
  const live = peerState.get(uid) || {};
  const read = async (owner, other) => (await getDoc(doc(window.netChatDB, "user", owner, "blockedUsers", other)).catch(() => null))?.exists() === true;
  return (live.iBlocked ?? await read(me, uid)) || (live.theyBlocked ?? await read(uid, me));
}

async function getSenderProfile(uid) {
  if (!uid) return { uid: "", userFullname: "NetChat User", profileImage: "" };
  if (senderProfileCache.has(uid)) return senderProfileCache.get(uid);
  let profile = { uid, userFullname: "NetChat User", profileImage: "" };
  try {
    const snap = await fastDoc(doc(window.netChatDB, "user", uid));
    if (snap.exists()) { profile = { uid, ...snap.data() }; try { localStorage.setItem(`nx:profile:${uid}`, JSON.stringify({ userFullname: profile.userFullname, netChatID: profile.netChatID, profileImage: profile.profileImage, privacy: profile.privacy })); } catch (_) {} }
  } catch (error) {
    try {
      const cached = JSON.parse(localStorage.getItem(`nx:profile:${uid}`) || "null");
      if (cached) profile = { uid, ...cached };
    } catch {}
  }
  const safeProfile = {
    uid,
    userFullname: profile.userFullname || profile.name || "NetChat User",
    netChatID: profile.netChatID || "",
    profileImage: profile.profileImage || "",
    about: profile.about || "",
    privacy: profile.privacy || {}
  };
  if (uid !== window.netChatAuthUser?.uid) {
    watchPeer(uid);
    const live = peerState.get(uid) || {};
    if (live.user) Object.assign(safeProfile, { userFullname: live.user.userFullname || safeProfile.userFullname, profileImage: live.user.profileImage || "", privacy: live.user.privacy || {} });
    const me = window.netChatAuthUser.uid;
    const blocked = async (owner, other) => (await fastDoc(doc(window.netChatDB, "user", owner, "blockedUsers", other)).catch(() => null))?.exists() === true;
    const iBlocked = live.iBlocked ?? await blocked(me, uid);
    const theyBlocked = live.theyBlocked ?? await blocked(uid, me);
    if (theyBlocked) safeProfile.profileImage = ""; // the blocker still sees the other person's photo
    const photoPrivacy = safeProfile.privacy?.pfp || "Everyone";
    if (photoPrivacy === "Nobody") safeProfile.profileImage = "";
    if (photoPrivacy === "Contacts") {
      const contact = await fastDoc(doc(window.netChatDB, "user", uid, "contacts", window.netChatAuthUser?.uid || "")).catch(() => null);
      if (!contact?.exists()) safeProfile.profileImage = "";
    }
  }
  senderProfileCache.set(uid, safeProfile);
  try { localStorage.setItem(`nx:profile:${uid}`, JSON.stringify(safeProfile)); } catch {}
  return safeProfile;
}

function cleanupConversationListeners() {
  if (currentTypingUnsubscribe) { currentTypingUnsubscribe(); currentTypingUnsubscribe = null; }
  if (currentPresenceUnsubscribe) { currentPresenceUnsubscribe(); currentPresenceUnsubscribe = null; }
  if (messagesUnsubscribe) { messagesUnsubscribe(); messagesUnsubscribe = null; }
}

async function openConversation(target, conversationId, options = {}) {
  const user = window.netChatAuthUser;
  if (!user || !target || !conversationId) return false;
  const targetUid = target.theNewCreatedUser || target.uid;
  const isGroup = target.isGroup === true || target.type === "group";
  if (!isGroup && (!targetUid || targetUid === user.uid)) {
    toast("You cannot start a private chat with yourself.");
    return false;
  }

  if (window.NCLock && !(await window.NCLock.allow(isGroup ? conversationId : createConversationId(user.uid, targetUid)))) return false;

  setTypingStatus(false);
  clearTimeout(typingTimeout);
  cleanupConversationListeners();
  activeTargetUser = target;
  activeConversationId = isGroup ? conversationId : createConversationId(user.uid, targetUid);
  activeChatData = isGroup ? target : null;
  if (!isGroup) {
    const openedConversationId = activeConversationId;
    getDoc(doc(window.netChatDB, "chats", openedConversationId)).then((snapshot) => {
      if (snapshot.exists() && activeConversationId === openedConversationId) activeChatData = snapshot.data();
    }).catch((error) => console.warn("Chat preferences could not be loaded:", error));
  }

  const screenEl = document.getElementById("chatScreen");
  if (screenEl) screenEl.dataset.conversationId = activeConversationId; // used by Chat Lock
  const avatar = document.getElementById("chatUserAvatar");
  const name = document.getElementById("chatUserName");
  const status = document.getElementById("chatUserStatus");
  const members = document.getElementById("groupMembersBtn");
  if (avatar) avatar.src = target.profileImage || target.groupImage || "default-avatar.png";
  if (name) name.textContent = target.userFullname || target.groupName || "NetChat User";
  if (status) status.textContent = isGroup ? "Group" : "";
  if (members) members.hidden = !isGroup;
  const contactItem = document.getElementById("viewContactBtn");
  if (contactItem) contactItem.innerHTML = `<span class="material-symbols-outlined">${isGroup ? "groups" : "person"}</span> ${isGroup ? "Group info" : "View contact"}`;
  const deleteGroupItem = document.getElementById("deleteGroupMenuItem");
  if (deleteGroupItem) deleteGroupItem.hidden = !isGroup;
  document.getElementById("chatScreen")?.classList.toggle("is-group-chat", isGroup);
  document.getElementById("chatScreen")?.setAttribute("data-conversation-id", activeConversationId);
  document.getElementById("chatMessagesBody")?.setAttribute("aria-live", "polite");
  const screen = document.getElementById("chatScreen");
  if (screen) screen.style.display = "flex";

  // Resolve persistent block state before exposing conversation content or the composer.
  const chatScreenForPrivacy = document.getElementById("chatScreen");
  if (!isGroup && chatScreenForPrivacy) chatScreenForPrivacy.style.visibility = "hidden";
  if (!isGroup && window.NXChatManagement?.refreshBlockState) {
    // Keep the screen hidden only while this active conversation's privacy
    // status is checked. A missing startup context is handled as a no-op.
    const check = Promise.resolve(window.NXChatManagement.refreshBlockState()).catch((error) => console.warn("Block-state refresh failed:", error));
    await Promise.race([check, new Promise((done) => setTimeout(done, 400))]);
    if (activeTargetUser !== target) return true; // a newer tap won
  }
  listenToConversationMessages(activeConversationId);
  if (chatScreenForPrivacy) chatScreenForPrivacy.style.visibility = "visible";
  if (isGroup) {
    window.dispatchEvent(new CustomEvent("netchat:group-open", { detail: { conversationId: activeConversationId, chat: target } }));
  } else {
    window.dispatchEvent(new CustomEvent("netchat:private-open", { detail: { conversationId: activeConversationId, target } }));
    listenToTypingStatus(activeConversationId, targetUid);
    listenToUserPresence(targetUid);
  }
  markMessagesAsRead(activeConversationId).catch((error) => console.warn("Read state could not be updated:", error));
  window.dispatchEvent(new CustomEvent("netchat:conversation-opened", { detail: { conversationId: activeConversationId, target } }));
  if (options.focus) setTimeout(() => document.getElementById("messageInput")?.focus(), 80);
  return true;
}
window.netChatOpenConversation = openConversation;
window.netChatGetActiveConversation = () => ({ target: activeTargetUser, conversationId: activeConversationId, chatData: activeChatData });
window.netChatGetSenderProfile = getSenderProfile;
window.netChatStopTyping = () => setTypingStatus(false);
window.netChatUpdateActiveChat = (data) => {
  if (!data || !activeTargetUser?.isGroup) return;
  activeChatData = { ...(activeChatData || {}), ...data };
  Object.assign(activeTargetUser, data, { isGroup: true });
};

function createContactRequestId(fromUid, toUid) {
  return `${fromUid}_${toUid}`;
}

async function sendContactRequest() {
  const currentUser = window.netChatAuthUser;
  const targetUser = activeTargetUser;

  if (!currentUser || !targetUser?.uid) return;
  if (currentUser.uid === targetUser.uid) return;
  const peerUid = targetUser.theNewCreatedUser || targetUser.uid;
  const ownBlock = await getDoc(doc(window.netChatDB, "user", currentUser.uid, "blockedUsers", peerUid)).catch(() => null);
  if (ownBlock?.exists()) { toast("Unblock this contact before sending a contact request"); return; }

  const requestId = createContactRequestId(currentUser.uid, peerUid);
  const requestRef = doc(window.netChatDB, "contactRequests", requestId);
  const existingRequest = await getDoc(requestRef);

  if (existingRequest.exists()) {
    const existingData = existingRequest.data();
    if (existingData.status === "pending" || existingData.status === "accepted") return;
  }

  await setDoc(requestRef, {
    fromUid: currentUser.uid,
    toUid: peerUid,
    status: "pending",
    createdAt: serverTimestamp(),
    respondedAt: null
  });

  const systemInboxRef = doc(
    window.netChatDB,
    "systemInbox",
    peerUid,
    "items",
    requestId
  );

  await setDoc(systemInboxRef, {
    type: "contact_request",
    requestId: requestId,
    fromUid: currentUser.uid,
    createdAt: serverTimestamp(),
    read: false
  });
  try { window.NCPush?.notifySystem?.([{ uid: peerUid, id: requestId }]); } catch {}   // phone alert with the requester's picture
}

async function getContactRelationship(targetUid) {
  const currentUser = window.netChatAuthUser;
  if (!currentUser || !targetUid) return "none";

  const myContactRef = doc(window.netChatDB, "user", currentUser.uid, "contacts", targetUid);
  const sentRequestRef = doc(window.netChatDB, "contactRequests", createContactRequestId(currentUser.uid, targetUid));
  const receivedRequestRef = doc(window.netChatDB, "contactRequests", createContactRequestId(targetUid, currentUser.uid));

  const [contactSnap, sentRequestSnap, receivedRequestSnap] = await Promise.all([
    getDoc(myContactRef),
    getDoc(sentRequestRef),
    getDoc(receivedRequestRef)
  ]);

  if (contactSnap.exists()) return "contact";
  if (sentRequestSnap.exists() && sentRequestSnap.data().status === "pending") return "request_sent";
  if (receivedRequestSnap.exists() && receivedRequestSnap.data().status === "pending") return "request_received";
  return "none";
}

async function acceptContactRequest(requestId) {
  const currentUser = window.netChatAuthUser;
  if (!currentUser || !requestId) return false;

  const requestRef = doc(window.netChatDB, "contactRequests", requestId);
  const requestSnap = await getDoc(requestRef);
  if (!requestSnap.exists()) return false;

  const requestData = requestSnap.data();
  if (requestData.toUid !== currentUser.uid || requestData.status !== "pending") return false;

  const fromUid = requestData.fromUid;
  const toUid = requestData.toUid;

  const myContactRef = doc(window.netChatDB, "user", toUid, "contacts", fromUid);
  const otherContactRef = doc(window.netChatDB, "user", fromUid, "contacts", toUid);

  const batch = writeBatch(window.netChatDB);

  batch.set(myContactRef, { status: "accepted", addedAt: serverTimestamp() });
  batch.set(otherContactRef, { status: "accepted", addedAt: serverTimestamp() });

  const systemInboxItemRef = doc(window.netChatDB, "systemInbox", toUid, "items", requestId);

  batch.update(requestRef, { status: "accepted", respondedAt: serverTimestamp() });
  batch.update(systemInboxItemRef, {
    read: true,
    resolved: true,
    resolution: "accepted",
    resolvedAt: serverTimestamp()
  });

  await batch.commit();
  return true;
}

async function declineContactRequest(requestId) {
  const currentUser = window.netChatAuthUser;
  if (!currentUser || !requestId) return false;

  const requestRef = doc(window.netChatDB, "contactRequests", requestId);
  const requestSnap = await getDoc(requestRef);
  if (!requestSnap.exists()) return false;

  const requestData = requestSnap.data();
  if (requestData.toUid !== currentUser.uid || requestData.status !== "pending") return false;

  const systemInboxItemRef = doc(window.netChatDB, "systemInbox", currentUser.uid, "items", requestId);
  const batch = writeBatch(window.netChatDB);

  batch.update(requestRef, { status: "declined", respondedAt: serverTimestamp() });
  batch.update(systemInboxItemRef, {
    read: true,
    resolved: true,
    resolution: "declined",
    resolvedAt: serverTimestamp()
  });

  await batch.commit();
  return true;
}

if (!window.netChatUserReady) {
  window.netChatUserReady = new Promise((resolve) => {
    window.resolveNetChatUserReady = resolve;
  });
}

window.netChatFirebaseApp = app;
// Shared HTML escaping helper for group-management callbacks defined outside feature closures.
window.safe = window.safe || ((v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])));
console.log("FIREBASE PROJECT:", app.options.projectId);

// Analytics is optional. Some browsers/privacy settings block it; that must
// not prevent authentication, chats, or the rest of NetChat from starting.
let analytics = null;
try {
  analytics = getAnalytics(app);
} catch (error) {
  console.warn("Firebase Analytics unavailable; continuing without analytics.", error);
}

// Use standard Firestore memory caching for reliability. Persistent IndexedDB
// caching can produce asynchronous DOMException/AbortError failures on localhost
// when the browser cache is stale, locked, or interrupted.
let db;
try {
  db = getFirestore(app);
} catch (error) {
  console.error("Firestore initialization failed:", error);
  throw error;
}

window.netChatDB = db;
const placeholder = document.querySelector(".in");

window.netChatAuth = auth;
const realtimeDB = getDatabase(app);
window.netChatRealtimeDB = realtimeDB;

/*
 * AUTH GATE — nothing below runs for a user whose email Firebase has not verified.
 * Frontend checks are only the first layer: firestore.rules / database.rules.json also require
 * request.auth.token.email_verified == true, so an unverified token cannot read or write data.
 */
function netChatReleaseAuthGate() {
  document.getElementById("ncAuthGate")?.remove();   // un-hides <body> (see index.html)
  document.documentElement.classList.remove("nc-auth-pending");
}

function rememberLastPrimaryUid(user) { try { localStorage.setItem("nc:lastPrimaryUid", user.uid); } catch (_) {} }

function netChatGoToAuth(query) {
  location.replace("auth.html" + (query || ""));
}

onAuthStateChanged(auth, async (user) => {
  window.ncStage = "Signing you in";
  if (!user && isLinkedMode) {
    // The linked session on this device is gone (cleared storage, revoked and signed out…): forget it safely.
    abandonLinkedAccount({ keepMessage: "session=expired" });
    return;
  }
  if (!user) {
    // Distinguish an expired/revoked session from a first visit or an explicit logout.
    let wasSignedIn = false;
    try {
      wasSignedIn = sessionStorage.getItem("netchat_was_signed_in") === "1" && sessionStorage.getItem("netchat_logout") !== "1";
      sessionStorage.removeItem("netchat_was_signed_in");
      if (sessionStorage.getItem("netchat_logout") === "1") await clearMedia().catch(() => {});
      sessionStorage.removeItem("netchat_logout");
    } catch (_) {}
    location.replace("auth.html" + (wasSignedIn ? "?session=expired" : ""));
    return;
  }

  if (isLinkedMode) {
    // LINKED DEVICE: this device signed in anonymously and was authorised by the account owner. The database
    // (firestore.rules actor()) maps it to the owner's uid. Verify the session, then run as the owner.
    const boot = await bootLinkedSession(user);
    if (!boot.ok) return;
    user = boot.user;
    window.netChatLinkedDevice = boot.info;
  }

  // 1) Always ask Firebase for the real emailVerified value (a cached user object may be stale).
  const refreshUser = async () => { try {
    await reload(user);
  } catch (error) {
    if (["auth/user-token-expired", "auth/user-disabled", "auth/user-not-found", "auth/invalid-user-token"].includes(error.code)) {
      try { await signOut(auth); } catch (_) {}
      location.replace("auth.html?session=expired");
      return;
    }
    // Offline / transient: we can only trust a user that is ALREADY known to be verified.
    console.warn("Could not refresh the Firebase user:", error);
  } };
  // Verified users are not made to wait for the network.
  if (!isLinkedMode) { const p = refreshUser(); if (!user.emailVerified) await p; }
  if (!user.emailVerified) {
    location.replace("auth.html?pending=1");   // pending registration: verification screen lives on auth.html
    return;
  }
  if (!isLinkedMode) rememberLastPrimaryUid(user);

  // 2) Security Rules read email_verified from the ID token; refresh it if it is stale.
  if (!isLinkedMode) (async () => { try {
    const tokenResult = await user.getIdTokenResult();
    if (tokenResult.claims.email_verified !== true) await user.getIdToken(true);
  } catch (error) {
    console.warn("Could not refresh the ID token:", error);
  } })();

  try { sessionStorage.setItem("netchat_was_signed_in", "1"); } catch (_) {}
  window.netChatAuthUser = user;
  setTimeout(flushOutbox, 1500);
  if (typeof renderMyCard === "function") renderMyCard();

  const userDocRef = doc(db, "user", user.uid);
  window.netChatUserRef = userDocRef;

  window.ncStage = "Getting your profile";
  // Never keep a verified user locked out while the profile is slow: open the app after 2.5 s with what this
  // phone already knows. Read receipts and typing stay off until the real privacy settings arrive.
  const openEarly = setTimeout(() => {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(`nc:me:${user.uid}`) || "null"); } catch (_) {}
    window.netChatUserData = {
      uid: user.uid,
      userFullname: user.displayName || "NetChat User",
      userEmail: user.email || "",
      privacy: { readReceipts: false, typing: false },
      ...saved
    };
    netChatReleaseAuthGate();
    const nameEl = document.getElementById("profileName");
    if (nameEl) nameEl.textContent = window.netChatUserData.userFullname;
    window.resolveNetChatUserReady(window.netChatUserData);
  }, 2500);

  let userSnapshot;
  try {
    userSnapshot = await getDocFromCache(userDocRef).catch(() => getDoc(userDocRef));
  } catch (error) {
    console.log("Online Firestore read failed:", error);
    try {
      userSnapshot = await getDocFromCache(userDocRef);
    } catch (cacheError) {
      console.error("Offline cache read failed:", cacheError);
      // Verified user, profile unreadable (offline): keep the shell usable rather than leaving
      // the UI waiting forever for netChatUserReady. This does NOT write anything.
      clearTimeout(openEarly);
      window.netChatUserData = {
        privacy: { readReceipts: false, typing: false },
        uid: user.uid,
        userFullname: user.displayName || (user.email ? user.email.split("@")[0] : "NetChat User"),
        userEmail: user.email || "",
        netChatID: `NC-${user.uid.slice(0, 8).toUpperCase()}`
      };
      netChatReleaseAuthGate();
      window.resolveNetChatUserReady?.(window.netChatUserData);
      return;
    }
  }

  clearTimeout(openEarly);
  // Keep the e-mail address private: copy it to userPrivate, then remove it from the profile others can read.
  if (userSnapshot.exists() && userSnapshot.data().userEmail && user.email) {
    setDoc(doc(window.netChatDB, "userPrivate", user.uid), { email: user.email })
      .then(() => updateDoc(userDocRef, { userEmail: deleteField() }))
      .catch((error) => console.warn("E-mail could not be made private yet:", error));
  } else if (userSnapshot.exists() && user.email && !localStorage.getItem(`nc:private:${user.uid}`)) {
    setDoc(doc(window.netChatDB, "userPrivate", user.uid), { email: user.email })
      .then(() => localStorage.setItem(`nc:private:${user.uid}`, "1"))
      .catch((error) => console.warn("Private details not saved:", error));
  }
  if (!userSnapshot.exists()) {
    // A verified Auth account without a Firestore profile is an INCOMPLETE registration.
    // The client no longer fabricates profiles here; auth.html creates it once, safely.
    netChatGoToAuth("?complete=1");
    return;
  }

  const userData = userSnapshot.data();
  netChatReleaseAuthGate();
  onSnapshot(userDocRef, (fresh) => {
    if (!fresh.exists()) return; // never replace a good profile with nothing
    window.netChatUserData = { ...(window.netChatUserData || {}), ...fresh.data() };
    renderMyCard().catch(() => {});
  }, (error) => console.warn("Profile refresh failed:", error));

  if (!userData.privacy) {
    const defaultPrivacy = {
      lastSeen: "Everyone",
      pfp: "Everyone",
      readReceipts: true,
      typing: true,
      grpInv: "Everyone"
    };
    userData.privacy = defaultPrivacy;
    try {
      setDoc(userDocRef, { privacy: defaultPrivacy }, { merge: true }).catch(console.warn);
    } catch (error) {
      console.error("Failed to save default privacy settings:", error);
    }
  }

  window.netChatUserData = userData;
  window.resolveNetChatUserReady(userData);
  try {
    const { userFullname, netChatID, profileImage, about, privacy } = userData;
    localStorage.setItem(`nc:me:${user.uid}`, JSON.stringify({ userFullname, netChatID, profileImage, about, privacy }));
  } catch (_) {}
  try {
    // Keep this device's account list (name / ID / photo shown in the account switcher) up to date.
    if (isLinkedMode) upsertAccount({ key: activeAccountKey, name: userData.userFullname || "", netChatID: userData.netChatID || "", photo: /^https?:/.test(userData.profileImage || "") ? userData.profileImage : "", lastUsed: Date.now() });
    else rememberPrimary(user.uid, userData);
  } catch (_) {}

  const profileImage = document.getElementById("profileImage");

  if (userData && userData.profileImage) {
    profileImage.src = userData.profileImage;
    profileImage.style.display = "block";

    const myStatusAvatarImg = document.getElementById("myAvatarImg");
    if (myStatusAvatarImg) myStatusAvatarImg.src = userData.profileImage;

    placeholder.style.display = "none";

    const statusProfileImage = document.getElementById("statusProfileImage");
    if (statusProfileImage) statusProfileImage.src = userData.profileImage;
  } else {
    profileImage.style.display = "none";
    placeholder.style.display = "flex";
  }

  document.getElementById("profileName").textContent = userData.userFullname || "";

  const statusProfileName = document.getElementById("statusProfileName");
  if (statusProfileName) statusProfileName.textContent = userData.userFullname || "My status";

  document.getElementById("netchatIdValue").textContent = userData.netChatID || "—";
  const settingsEmailEl = document.getElementById("settingsEmail");
  if (settingsEmailEl) settingsEmailEl.textContent = user.email || userData.userEmail || "—";
  const settingsIdEl = document.getElementById("settingsNetchatId");
  if (settingsIdEl) settingsIdEl.textContent = userData.netChatID || "—";
  document.getElementById("bio").textContent = userData.about || "";
});

const chatList = document.getElementById("chatList");

function formatChatTime(timestamp) {
  if (!timestamp) return "";

  const date = timestamp.toDate();
  const nowDate = new Date();

  const isToday =
    date.getFullYear() === nowDate.getFullYear() &&
    date.getMonth() === nowDate.getMonth() &&
    date.getDate() === nowDate.getDate();

  if (isToday) {
    return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }

  const yesterday = new Date(nowDate);
  yesterday.setDate(nowDate.getDate() - 1);

  const isYesterday =
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate();

  if (isYesterday) return "Yesterday";

  if (date.getFullYear() === nowDate.getFullYear()) {
    return date.toLocaleDateString([], { month: "short", day: "numeric" });
  }

  return date.toLocaleDateString([], { month: "long", day: "numeric", year: "numeric" });
}

function escapeHTML(str) {
  return String(str).replace(/[&<>'"]/g,
    tag => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[tag] || tag)
  );
}

function safeMessageMediaUrl(value) {
  try {
    const url = new URL(String(value || ""), window.location.href);
    return ["https:", "http:", "blob:"].includes(url.protocol) ? url.href : "";
  } catch { return ""; }
}

function formatMessageBytes(bytes) {
  const value = Number(bytes || 0);
  if (!value) return "";
  if (value < 1024 * 1024) return `${Math.max(1, Math.round(value / 1024))} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

function formatAudioSeconds(value) {
  const seconds = Math.max(0, Math.floor(Number(value) || 0));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function messageDateLabel(value) {
  const date = value?.toDate ? value.toDate() : (value ? new Date(value) : null);
  if (!date || Number.isNaN(date.getTime())) return "";
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (sameDay(date, today)) return "Today";
  if (sameDay(date, yesterday)) return "Yesterday";
  return date.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short", year: date.getFullYear() === today.getFullYear() ? undefined : "numeric" });
}

function senderTone(uid) {
  let hash = 0;
  for (const char of String(uid || "")) hash = ((hash << 5) - hash + char.charCodeAt(0)) | 0;
  return Math.abs(hash) % 6;
}

function renderVoiceOrAudio(media, index) {
  const url = safeMessageMediaUrl(media.url);
  if (!url) return `<div class="chat-message-media-failed"><span class="material-symbols-outlined">error</span><span>Audio unavailable</span></div>`;
  const duration = Number(media.duration || 0);
  const shape = [30, 62, 44, 86, 68, 34, 58, 94, 78, 46, 72, 88, 52, 28, 64, 82, 48, 38, 76, 60, 42, 68, 36, 24];
  const shift = Number(media.bytes || 0) % shape.length;
  const bars = shape.map((_, bar) => `<i style="--h:${shape[(bar + shift) % shape.length]}%"></i>`).join("");
  const label = media.fileName && !/^voice-\d+\.webm$/i.test(media.fileName) ? `<span class="nx-audio-name">${escapeHTML(media.fileName)}</span>` : "";
  return `<div class="nx-voice-note" data-audio-index="${index}" data-duration="${duration || 0}" data-url="${escapeHTML(url)}">
    <audio preload="metadata" src="${escapeHTML(url)}"></audio>
    <span class="nx-voice-face"><span class="material-symbols-outlined">person</span></span>
    <button type="button" class="nx-voice-play" aria-label="Play voice message"><span class="material-symbols-outlined">play_arrow</span></button>
    <div class="nx-voice-track">${label}<div class="nx-voice-line"><div class="nx-voice-wave" aria-hidden="true">${bars}</div><div class="nx-voice-wave on" aria-hidden="true">${bars}</div><input type="range" min="0" max="100" step="0.1" value="0" aria-label="Seek"></div><small>${duration ? formatAudioSeconds(duration) : "0:00"}</small></div>
    <button type="button" class="nx-voice-speed" aria-label="Change playback speed">1×</button>
  </div>`;
}

function renderDocumentMessage(media) {
  const url = safeMessageMediaUrl(media.url);
  const name = media.fileName || `Document.${media.format || "file"}`;
  const details = [String(media.format || name.split(".").pop() || "FILE").toUpperCase(), formatMessageBytes(media.bytes)].filter(Boolean).join(" · ");
  if (!url) return `<div class="chat-message-media-failed"><span class="material-symbols-outlined">error</span><span>Document unavailable</span></div>`;
  return `<a class="nx-document-message" href="${escapeHTML(url)}" target="_blank" rel="noopener noreferrer">
    <span class="nx-document-icon"><span class="material-symbols-outlined">description</span></span>
    <span class="nx-document-meta"><b>${escapeHTML(name)}</b><small>${escapeHTML(details)}</small></span>
    <span class="material-symbols-outlined nx-document-open">open_in_new</span>
  </a>`;
}

function renderPollMessage(messageData, messageId) {
  // Advanced polls (Feature 8). Same message document and the same legacy fields as before:
  //   poll{question, options[{id,text}], multiple, closed, closesAt, createdBy}  +  pollVotes{uid: id | [ids]}   (public polls)
  // New optional fields: poll.anonymous / poll.lockVotes, and for anonymous polls the public tally
  // pollCounts{option_n: n} + pollVoters (private ballots live in messages/{id}/ballots/{uid}).
  const poll = messageData.poll;
  if (!poll?.question || !Array.isArray(poll.options)) return "";
  const myUid = window.netChatAuthUser?.uid;
  const anonymous = poll.anonymous === true;
  const optionIds = new Set(poll.options.map((option) => option.id));
  const counts = Object.fromEntries(poll.options.map((option) => [option.id, 0]));
  let mine = [], voters = 0;
  if (anonymous) {
    const tally = messageData.pollCounts || {};
    poll.options.forEach((option) => { counts[option.id] = Math.max(0, Number(tally[option.id]) || 0); });
    voters = Math.max(0, Number(messageData.pollVoters) || 0);
    mine = (window.__ncBallots && window.__ncBallots[messageId]) || [];
  } else {
    const votes = Object.entries(messageData.pollVotes || {});
    const validVotes = votes.filter(([, value]) => (Array.isArray(value) ? value : [value]).some((id) => optionIds.has(id)));
    const mySelection = myUid ? (votes.find(([uid]) => uid === myUid)?.[1] || []) : [];
    mine = Array.isArray(mySelection) ? mySelection : [mySelection];
    validVotes.forEach(([, value]) => (Array.isArray(value) ? value : [value]).forEach((id) => { if (id in counts) counts[id] += 1; }));
    voters = validVotes.length;
  }
  const closeMs = poll.closesAt?.toMillis ? poll.closesAt.toMillis() : (poll.closesAt ? new Date(poll.closesAt).getTime() : 0);
  const closeDate = closeMs && !Number.isNaN(closeMs) ? new Date(closeMs) : null;
  const expired = !!(closeDate && closeDate.getTime() <= Date.now());
  const closed = poll.closed === true || expired;
  const totalSelections = Object.values(counts).reduce((sum, count) => sum + count, 0);
  const denominator = poll.multiple ? Math.max(voters, 1) : Math.max(totalSelections, 1);
  const top = Math.max(0, ...Object.values(counts));
  const options = poll.options.map((option) => {
    const count = counts[option.id] || 0;
    const percent = (poll.multiple ? voters : totalSelections) ? Math.min(100, Math.round(count / denominator * 100)) : 0;
    const selected = mine.includes(option.id);
    return `<button type="button" class="nx-poll-option ${selected ? "selected" : ""} ${closed && count && count === top ? "leading" : ""}" data-poll-vote="${escapeHTML(option.id)}" data-poll-message-id="${escapeHTML(messageId)}" aria-pressed="${selected}" ${closed || !myUid ? "disabled" : ""}>
      <i style="width:${percent}%"></i><span class="nx-poll-text">${escapeHTML(option.text)}</span><em class="nx-poll-pct">${percent}%</em><b>${count}</b>
    </button>`;
  }).join("");
  const closing = poll.closed === true ? "Poll closed by its creator" : expired ? "Poll ended" : closeDate ? `Closes ${closeDate.toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}` : (poll.multiple ? "Choose one or more options" : "Choose one option");
  const isCreator = myUid && messageData.senderId === myUid;
  const badges = `<span class="nx-poll-badge ${anonymous ? "anon" : ""}"><span class="material-symbols-outlined">${anonymous ? "visibility_off" : "groups"}</span>${anonymous ? "Anonymous" : "Public votes"}</span>${poll.multiple ? `<span class="nx-poll-badge"><span class="material-symbols-outlined">checklist</span>Multiple</span>` : ""}<span class="nx-poll-badge ${closed ? "closed" : "open"}">${closed ? "Closed" : "Open"}</span>`;
  return `<div class="nx-poll ${closed ? "is-closed" : ""}" data-poll-id="${escapeHTML(messageId)}" data-anon="${anonymous ? 1 : 0}" ${closeDate && !closed ? `data-closes="${closeDate.getTime()}"` : ""}>
    <div class="nx-poll-question"><span class="material-symbols-outlined">poll</span><b>${escapeHTML(poll.question)}</b>${isCreator ? `<button type="button" class="nx-poll-admin" data-poll-admin="${escapeHTML(messageId)}" aria-label="Manage poll"><span class="material-symbols-outlined">more_vert</span></button>` : ""}</div>
    <div class="nx-poll-badges">${badges}</div>
    <small class="nx-poll-status">${escapeHTML(closing)}</small><div class="nx-poll-options">${options}</div>
    <div class="nx-poll-foot"><small>${voters} voter${voters === 1 ? "" : "s"} · ${totalSelections} vote${totalSelections === 1 ? "" : "s"}</small><button type="button" class="nx-poll-results" data-poll-results="${escapeHTML(messageId)}">Results</button></div>
  </div>`;
}

/* ---------- global per-conversation chat theme runtime ---------- */
const GLOBAL_CHAT_THEMES = [
  { id:"ocean", wall:"#071923", pattern:"radial-gradient(rgba(0,229,255,.10) 1px,transparent 1px)", incoming:"rgba(17,43,55,.88)", out1:"#4338CA", out2:"#6366F1", border:"rgba(129,140,248,.38)", shape:"round", fx:"" },
  { id:"sunset", wall:"#211018", pattern:"radial-gradient(rgba(255,125,170,.11) 1px,transparent 1px)", incoming:"rgba(64,31,49,.90)", out1:"#ff5f8f", out2:"#ff8a3d", border:"rgba(255,120,150,.30)", shape:"round", fx:"" },
  { id:"aurora", wall:"#100d24", pattern:"radial-gradient(rgba(157,78,221,.13) 1px,transparent 1px)", incoming:"rgba(39,30,67,.90)", out1:"#9d4edd", out2:"#2dd4bf", border:"rgba(157,78,221,.32)", shape:"pill", fx:"neon" },
  { id:"forest", wall:"#081b16", pattern:"radial-gradient(rgba(52,211,153,.10) 1px,transparent 1px)", incoming:"rgba(19,55,43,.90)", out1:"#10b981", out2:"#047857", border:"rgba(52,211,153,.30)", shape:"round", fx:"" },
  { id:"rose", wall:"#211016", pattern:"radial-gradient(rgba(244,114,182,.10) 1px,transparent 1px)", incoming:"rgba(65,31,48,.90)", out1:"#f472b6", out2:"#db2777", border:"rgba(244,114,182,.28)", shape:"pill", fx:"" },
  { id:"gold", wall:"#21190a", pattern:"radial-gradient(rgba(251,191,36,.11) 1px,transparent 1px)", incoming:"rgba(62,48,20,.92)", out1:"#fbbf24", out2:"#d97706", border:"rgba(251,191,36,.30)", shape:"round", fx:"" },
  { id:"ice", wall:"#081722", pattern:"radial-gradient(rgba(125,211,252,.12) 1px,transparent 1px)", incoming:"rgba(25,48,64,.92)", out1:"#38bdf8", out2:"#2563eb", border:"rgba(125,211,252,.28)", shape:"sharp", fx:"glass" },
  { id:"lavender", wall:"#171022", pattern:"radial-gradient(rgba(196,181,253,.10) 1px,transparent 1px)", incoming:"rgba(49,35,72,.90)", out1:"#c084fc", out2:"#7c3aed", border:"rgba(196,181,253,.28)", shape:"pill", fx:"glass" },
  { id:"cherry", wall:"#200a0f", pattern:"radial-gradient(rgba(248,113,113,.10) 1px,transparent 1px)", incoming:"rgba(67,27,34,.90)", out1:"#ef4444", out2:"#be123c", border:"rgba(248,113,113,.28)", shape:"sharp", fx:"neon" },
  { id:"midnight", wall:"#050912", pattern:"radial-gradient(rgba(0,240,255,.07) 1px,transparent 1px)", incoming:"rgba(20,28,44,.94)", out1:"#00f0ff", out2:"#2563eb", border:"rgba(0,240,255,.32)", shape:"sharp", fx:"neon" },
  { id:"glass", wall:"#0d1420", pattern:"linear-gradient(135deg,rgba(255,255,255,.04) 25%,transparent 25%,transparent 50%,rgba(255,255,255,.04) 50%,rgba(255,255,255,.04) 75%,transparent 75%)", incoming:"rgba(255,255,255,.08)", out1:"rgba(0,229,255,.78)", out2:"rgba(124,58,237,.78)", border:"rgba(255,255,255,.20)", shape:"round", fx:"glass" },
  { id:"paper", wall:"#1b1915", pattern:"linear-gradient(rgba(255,255,255,.025) 1px,transparent 1px)", incoming:"rgba(66,61,52,.92)", out1:"#d97706", out2:"#b45309", border:"rgba(251,191,36,.22)", shape:"sharp", fx:"paper" }
];
const globalChatThemeStore = {
  key(id) { return `netchat:chat-theme:${id}`; },
  get(id) { try { return localStorage.getItem(this.key(id)) || "ocean"; } catch { return "ocean"; } }
};
function applyChatTheme(conversationId, themeId = globalChatThemeStore.get(conversationId)) {
  const body = document.getElementById("chatMessagesBody");
  if (!body || !conversationId) return;
  const theme = GLOBAL_CHAT_THEMES.find(t => t.id === themeId) || GLOBAL_CHAT_THEMES[0];
  body.classList.add("nc-chat-themed");
  [...body.classList].filter(c => /^theme-(round|sharp|pill|glass|neon|paper)$/.test(c)).forEach(c => body.classList.remove(c));
  body.classList.add(`theme-${theme.shape}`);
  if (theme.fx) body.classList.add(`theme-${theme.fx}`);
  body.style.setProperty("--theme-wall", theme.wall);
  body.style.setProperty("--theme-pattern", theme.pattern);
  body.style.setProperty("--theme-in", theme.incoming);
  body.style.setProperty("--theme-out1", theme.out1);
  body.style.setProperty("--theme-out2", theme.out2);
  body.style.setProperty("--theme-border", theme.border);
}
window.netChatApplyChatTheme = applyChatTheme;

let messagePage = { id: "", size: 60, visible: 0, wanted: null, fromBottom: null, reachedCleared: false };
function listenToConversationMessages(conversationId) {
  if (messagePage.id !== conversationId) messagePage = { id: conversationId, size: 60, visible: 0, wanted: null, fromBottom: null, reachedCleared: false };
  document.getElementById("ncLoadEarlier")?.remove();
  if (messagesUnsubscribe) messagesUnsubscribe();
  applyChatTheme(conversationId);

  const messagesRef = collection(window.netChatDB, "chats", conversationId, "messages");
  const messagesQuery = query(messagesRef, orderBy("timestamp", "asc"), limitToLast(messagePage.size));
  let renderRevision = 0;
  let chatDocState; // undefined = not loaded yet, null = document missing
  let lastSnapshot = null;

  const renderSnapshot = async (snapshot, options = {}) => {
    const revision = ++renderRevision;
    lastSnapshot = snapshot;
    const chatMessagesBody = document.getElementById("chatMessagesBody");
    if (!chatMessagesBody) return;
    // A blocked-state panel takes precedence over message snapshots.
    if (chatMessagesBody.querySelector(".nx-blocked-panel")) return;
    const myUid = window.netChatAuthUser?.uid;
    const isGroup = activeTargetUser?.isGroup === true || activeTargetUser?.type === "group";
    let chatState = chatDocState;
    if (chatState === undefined) {
      try { const stateSnap = await getDoc(doc(window.netChatDB, "chats", conversationId)); chatState = stateSnap.exists() ? stateSnap.data() : null; }
      catch (error) { console.warn("Per-user chat settings could not be loaded:", error); chatState = null; }
    }
    const clearedAt = chatState?.clearedFor?.[myUid];
    const clearedBeforeMs = clearedAt?.toMillis ? clearedAt.toMillis() : (clearedAt ? new Date(clearedAt).getTime() : 0);
    const visibleDocs = snapshot.docs.filter((messageDoc) => {
      const messageData = messageDoc.data({ serverTimestamps: "estimate" });
      const expiryMs = messageData.expiresAt?.toMillis ? messageData.expiresAt.toMillis() : (messageData.expiresAt ? new Date(messageData.expiresAt).getTime() : 0);
      const sentAt = messageData.timestamp?.toMillis ? messageData.timestamp.toMillis() : (messageData.timestamp ? new Date(messageData.timestamp).getTime() : 0);
      return !(Array.isArray(messageData.hiddenFor) && messageData.hiddenFor.includes(myUid))
        && !(expiryMs && expiryMs <= (window.NCMsg?.serverNow?.() ?? Date.now()))
        && !(clearedBeforeMs && sentAt && sentAt <= clearedBeforeMs);
    });
    messagePage.visible = visibleDocs.length;
    const oldest = snapshot.docs[0]?.data({ serverTimestamps: "estimate" }).timestamp?.toMillis?.() || 0;
    messagePage.reachedCleared = !!(clearedBeforeMs && oldest && oldest <= clearedBeforeMs);
    const messageProfiles = new Map();
    if (isGroup) {
      const senderIds = new Set();
      visibleDocs.forEach((messageDoc) => {
        const data = messageDoc.data();
        if (data.senderId) senderIds.add(data.senderId);
        if (data.replyTo?.senderId) senderIds.add(data.replyTo.senderId);
      });
      await Promise.all([...senderIds].map(async (uid) => {
        const profile = await getSenderProfile(uid);
        messageProfiles.set(uid, profile);
      }));
    }
    if (revision !== renderRevision || activeConversationId !== conversationId) return;

    window.currentChatSnapshotDocs = snapshot.docs;
    const previousTop = chatMessagesBody.scrollTop;
    const nearBottom = chatMessagesBody.scrollHeight - previousTop - chatMessagesBody.clientHeight < 150;
    const serverClientIds = new Set(snapshot.docs.map((messageDoc) => messageDoc.data().clientId).filter(Boolean));
    const optimisticRows = [...chatMessagesBody.querySelectorAll(".optimistic-message")].filter((row) => !serverClientIds.has(row.dataset.clientMessageId));
    let messagesHTML = "";
    let previousDay = "";
    const unreadDocs = [];

    visibleDocs.forEach((messageDoc) => {
      const messageData = messageDoc.data({ serverTimestamps: "estimate" });
      const isOutgoing = messageData.senderId === myUid;
      const messageId = messageDoc.id;
      const fullText = messageData.text || "";
      const replyTo = messageData.replyTo;
      const isDeleted = messageData.deleted === true;
      const isSystem = messageData.type === "system";
      const visibleLength = expandedMessageLengths.get(messageId) || 500;
      const displayText = fullText.slice(0, visibleLength);
      if (!isOutgoing && messageData.status !== "read") unreadDocs.push(messageDoc);

      const date = messageData.timestamp?.toDate ? messageData.timestamp.toDate() : null;
      const messageTime = date ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
      const day = messageDateLabel(messageData.timestamp);
      if (day && day !== previousDay) {
        messagesHTML += `<div class="nx-message-day" role="separator"><span>${escapeHTML(day)}</span></div>`;
        previousDay = day;
      }

      if (isSystem) {
        messagesHTML += `<div class="nx-system-message" data-message-id="${escapeHTML(messageId)}"><span class="material-symbols-outlined">info</span><p>${escapeHTML(fullText)}</p>${messageTime ? `<small>${escapeHTML(messageTime)}</small>` : ""}</div>`;
        return;
      }

      const status = ["sent", "delivered", "read"].includes(messageData.status) ? messageData.status : "sent";
      const statusIcon = isOutgoing ? `<span class="material-symbols-outlined msg-status ${status}">${messageDoc.metadata.hasPendingWrites ? "schedule" : status === "delivered" || status === "read" ? "done_all" : "done"}</span>` : "";
      const hasMore = visibleLength < fullText.length;
      const replySender = replyTo?.senderId === myUid ? (window.netChatUserData?.userFullname || "You") : (messageProfiles.get(replyTo?.senderId)?.userFullname || replyTo?.senderName || "NetChat User");
      const plainReplyHTML = !isDeleted && replyTo ? `<div class="message-reply" data-reply-to="${escapeHTML(replyTo.messageId || "")}"><span class="material-symbols-outlined">reply</span><div class="message-reply-content"><small>${escapeHTML(replySender)}</small><p>${escapeHTML(replyTo.text || "Media message")}</p></div></div>` : "";
      const sref = replyTo?.statusRef;
      const legacyStory = isGroup && !isDeleted && !sref?.statusId && !replyTo?.messageId && /^Story ·/.test(replyTo?.text || "");
      const msgMs = messageData.timestamp?.toMillis ? messageData.timestamp.toMillis() : 0;
      const quoteReady = !isDeleted && !sref?.statusId && !legacyStory && replyTo?.messageId && window.NCMsg;
      const replyHTML = quoteReady ? window.NCMsg.quoteHTML(replyTo, myUid) : legacyStory
        ? `<div class="message-reply status-reply" role="button" tabindex="0" data-status-id="" data-status-owner="${escapeHTML(replyTo.senderId || "")}" data-story-group="${escapeHTML(activeConversationId || "")}" data-story-preview="${escapeHTML(String(replyTo.text || "").replace(/^Story ·\s*/, ""))}" data-story-ts="${msgMs}"><span class="material-symbols-outlined">auto_stories</span><div class="message-reply-content"><small>Group story${replyTo.senderId === myUid ? " · yours" : ""} · tap to view</small><p>${escapeHTML(replyTo.text || "Story")}</p></div>${replyTo.thumb && /^https?:/.test(replyTo.thumb) ? `<img class="status-reply-thumb" src="${escapeHTML(replyTo.thumb)}" alt="" loading="lazy" onerror="this.remove()">` : ""}</div>`
        : (!isDeleted && sref?.statusId)
        ? `<div class="message-reply status-reply" role="button" tabindex="0" data-status-id="${escapeHTML(sref.statusId)}" data-status-owner="${escapeHTML(sref.ownerUid || "")}"${sref.groupId ? ` data-story-group="${escapeHTML(sref.groupId)}"` : ""}><span class="material-symbols-outlined">auto_stories</span><div class="message-reply-content"><small>${sref.groupId ? "Group story" : "Status"}${replyTo.senderId === myUid ? " · yours" : ""} · tap to view</small><p>${escapeHTML(replyTo.text || "Status")}</p></div>${sref.thumb && /^https?:/.test(sref.thumb) ? `<img class="status-reply-thumb" src="${escapeHTML(sref.thumb)}" alt="" loading="lazy" onerror="this.remove()">` : ""}</div>`
        : plainReplyHTML;

      const mediaArray = isDeleted ? [] : (Array.isArray(messageData.media) ? messageData.media : []);
      const isVoice = (media) => media.resourceType === "audio" || String(media.mimeType || "").startsWith("audio/") || /^voice-\d+\./i.test(media.fileName || "");
      const visualMedia = mediaArray.filter((media) => !isVoice(media) && (media.resourceType === "image" || media.resourceType === "video" || (!media.resourceType && media.url)));
      const otherMedia = mediaArray.filter((media) => !visualMedia.includes(media));
      const maxVisible = 4;
      const overflowCount = Math.max(0, visualMedia.length - maxVisible);
      // Real images in the bubble: small Cloudinary thumbnails (falling back to the original) — never "tap to download" boxes for your own media.
      const mediaItemsHTML = visualMedia.slice(0, maxVisible).map((media, index) => {
        const isVideo = media.resourceType === "video";
        const isUploading = media.uploadState === "uploading";
        const isFailed = media.uploadState === "failed";
        const url = safeMessageMediaUrl(media.url);
        if (isFailed || !url) return `<div class="chat-media-container is-broken"><span class="material-symbols-outlined">${isFailed ? "error" : "broken_image"}</span><span>${isFailed ? "Upload failed" : "Media unavailable"}</span></div>`;
        const shown = isVideo ? gridUrl(url, 520) : gridUrl(url, visualMedia.length === 1 ? 800 : 520);
        const showOverflowBadge = overflowCount > 0 && index === maxVisible - 1;
        return `<div class="chat-media-container" data-kind="${isVideo ? "video" : "image"}" data-media-index="${index}" data-raw-index="${mediaArray.indexOf(media)}"${isVideo && visualMedia.length === 1 && media.width > 0 && media.height > 0 ? ` style="aspect-ratio:${Number(media.width)}/${Number(media.height)}"` : ""}><img class="chat-message-image" src="${escapeHTML(shown)}" data-full="${escapeHTML(url)}" alt="${isVideo ? "Video" : "Photo"}" loading="lazy" decoding="async" onerror="if(!this.dataset.fb){this.dataset.fb=1;this.src=this.dataset.full}else{this.closest('.chat-media-container').classList.add('is-broken');this.remove()}">${isVideo ? `<span class="nx-vid-badge"><span class="material-symbols-outlined">play_arrow</span></span>` : ""}${isUploading ? `<div class="media-upload-overlay"><span class="material-symbols-outlined spin">progress_activity</span></div>` : ""}${showOverflowBadge ? `<div class="media-overflow-overlay"><span>+${overflowCount}</span></div>` : ""}</div>`;
      }).join("");
      const mediaHTML = visualMedia.length ? `<div class="chat-media-grid nx-media-grid" data-count="${Math.min(visualMedia.length, maxVisible)}">${mediaItemsHTML}</div>` : "";
      const attachmentsHTML = otherMedia.map((media, index) => isVoice(media) ? renderVoiceOrAudio(media, index) : renderDocumentMessage(media)).join("");
      const pollHTML = !isDeleted && messageData.type === "poll" ? renderPollMessage(messageData, messageId) : "";
      const locationHTML = !isDeleted && messageData.type === "location" && messageData.location && window.NetChatLocation ? window.NetChatLocation.cardHTML(messageData, messageId, conversationId, myUid) : "";
      const readButton = fullText.length > 500 ? `<button class="read-more-btn" data-message-id="${escapeHTML(messageId)}">${hasMore ? "Read more" : "Read less"}</button>` : "";
      const messageReactions = messageData.reactions || {};
      const reactionChipsHTMLLegacy = Object.entries(messageReactions).filter(([reactionUid]) => reactionUid && reactionUid !== "undefined").map(([reactionUid, emoji]) => `<button class="msg-reaction-chip ${reactionUid === myUid ? "mine" : ""}" data-react-uid="${escapeHTML(reactionUid)}">${escapeHTML(emoji)}</button>`).join("");
      const reactionsHTML = isDeleted ? "" : (window.NCMsg ? window.NCMsg.reactionsHTML(messageReactions, myUid) : (reactionChipsHTMLLegacy ? `<div class="msg-reactions">${reactionChipsHTMLLegacy}</div>` : ""));
      const forwardedHTML = !isDeleted && messageData.forwarded ? `<div class="msg-forwarded"><span class="material-symbols-outlined">forward</span><span>Forwarded</span>${messageData.forwarded.fromName ? `<small>from ${escapeHTML(messageData.forwarded.fromUid === myUid ? "you" : messageData.forwarded.fromName)}</small>` : ""}</div>` : "";
      const editedHTML = !isDeleted && messageData.edited ? `<span class="msg-edited" title="${messageData.editedAt?.toDate ? escapeHTML(messageData.editedAt.toDate().toLocaleString()) : "Edited"}">Edited</span>` : "";
      const sender = messageProfiles.get(messageData.senderId) || { uid: messageData.senderId, userFullname: "NetChat User", profileImage: "" };
      const groupAvatar = isGroup && !isOutgoing ? `<button type="button" class="msg-sender-avatar sender-tone-${senderTone(messageData.senderId)}" data-sender-id="${escapeHTML(messageData.senderId)}" aria-label="View ${escapeHTML(sender.userFullname)}"><img src="${escapeHTML(sender.profileImage || "default-avatar.png")}" alt=""></button>` : "";
      const senderName = isGroup && !isOutgoing ? `<button type="button" class="msg-sender-name sender-tone-${senderTone(messageData.senderId)}" data-sender-id="${escapeHTML(messageData.senderId)}">${escapeHTML(sender.userFullname)}</button>` : "";
      const bubble = `<div class="msg-bubble">${senderName}${forwardedHTML}${replyHTML}${mediaHTML}${attachmentsHTML}${pollHTML}${locationHTML}${!isDeleted && fullText ? `<p class="msg-text">${linkifyMessageText(displayText)}</p>` : ""}${isDeleted ? `<p class="msg-text msg-deleted">This message was deleted</p>` : ""}${readButton}<div class="msg-meta">${editedHTML}<span class="msg-time">${escapeHTML(messageTime)}</span>${statusIcon}</div>${reactionsHTML}</div>`;
      messagesHTML += `<div class="msg-row ${isOutgoing ? "outgoing" : "incoming"} ${isGroup && !isOutgoing ? "group-incoming" : ""}" data-message-id="${escapeHTML(messageId)}" data-sender-uid="${escapeHTML(messageData.senderId || "")}">${groupAvatar}${isGroup && !isOutgoing ? `<div class="msg-group-content">${bubble}</div>` : bubble}</div>`;
    });

    const groupInfo = activeChatData || activeTargetUser || {};
    const welcomeHTML = ""; // the "View group info" card was removed: Group info lives in the ⋮ menu
    const liveNotes = new Map();
    chatMessagesBody.querySelectorAll("[data-message-id] .nx-voice-note").forEach((n) => liveNotes.set(`${n.closest("[data-message-id]").dataset.messageId}:${n.dataset.audioIndex}:${n.dataset.url}`, n));
    chatMessagesBody.innerHTML = welcomeHTML + (messagesHTML || `<div class="chat-empty-state"><span class="material-symbols-outlined">forum</span><b>No messages yet</b><p>Start the conversation with your first message.</p></div>`);
    optimisticRows.forEach((row) => chatMessagesBody.appendChild(row));
    chatMessagesBody.querySelectorAll("[data-message-id] .nx-voice-note").forEach((n) => {
      const old = liveNotes.get(`${n.closest("[data-message-id]").dataset.messageId}:${n.dataset.audioIndex}:${n.dataset.url}`);
      if (old) n.replaceWith(old);
    });

    chatMessagesBody.querySelectorAll(".message-reply:not(.nxq):not(.status-reply)").forEach((replyElement) => {
      replyElement.addEventListener("click", () => {
        const originalMessageId = replyElement.dataset.replyTo;
        if (!originalMessageId) return;
        const originalMessage = [...chatMessagesBody.querySelectorAll("[data-message-id]")].find((row) => row.dataset.messageId === originalMessageId);
        if (!originalMessage) return;
        originalMessage.scrollIntoView({ behavior: "smooth", block: "center" });
        setTimeout(() => { originalMessage.classList.add("reply-highlight"); setTimeout(() => originalMessage.classList.remove("reply-highlight"), 1500); }, 350);
      });
    });

    chatMessagesBody.querySelectorAll(".msg-row").forEach((messageRow) => {
      let startX = 0, currentX = 0, isSwiping = false;
      messageRow.addEventListener("touchstart", (event) => { startX = currentX = event.touches[0].clientX; isSwiping = false; }, { passive: true });
      messageRow.addEventListener("touchmove", (event) => {
        currentX = event.touches[0].clientX;
        const distance = currentX - startX;
        if (distance > 10) { isSwiping = true; messageRow.style.transform = `translateX(${Math.min(distance, 80)}px)`; }
      }, { passive: true });
      messageRow.addEventListener("touchend", () => {
        const distance = currentX - startX;
        messageRow.style.transform = "";
        if (isSwiping && distance >= 50) {
          const messageDoc = snapshot.docs.find((item) => item.id === messageRow.dataset.messageId);
          if (!messageDoc || messageDoc.data().type === "system") return;
          const data = messageDoc.data();
          startReplyTo(messageDoc.id);
        }
        isSwiping = false;
      });
    });

    chatMessagesBody.querySelectorAll(".read-more-btn").forEach((button) => {
      button.addEventListener("click", () => {
        const messageId = button.dataset.messageId;
        const currentLength = expandedMessageLengths.get(messageId) || 500;
        const messageDoc = snapshot.docs.find((item) => item.id === messageId);
        if (!messageDoc) return;
        const fullText = messageDoc.data().text || "";
        if (currentLength < fullText.length) expandedMessageLengths.set(messageId, Math.min(currentLength + 500, fullText.length));
        else expandedMessageLengths.delete(messageId);
        renderSnapshot(snapshot, { preserveScroll: true }).then(() => { if (activeConversationId === conversationId) placeLoadEarlier(snapshot); });
      });
    });

    const cancelReplyBtn = document.getElementById("cancelReplyBtn");
    if (cancelReplyBtn) cancelReplyBtn.onclick = () => { replyingToMessage = null; paintReplyPreview(); };

    queueMicrotask(() => window.NCMsg?.afterRender());

    chatMessagesBody.querySelectorAll(".msg-bubble").forEach((bubble) => {
      let pressTimer = null;
      const startPress = (event) => {
        const targetId = bubble.closest(".msg-row")?.dataset.messageId;
        if (!targetId) return;
        const pointX = event.touches?.[0]?.clientX ?? event.clientX ?? window.innerWidth / 2;
        const pointY = event.touches?.[0]?.clientY ?? event.clientY ?? window.innerHeight / 2;
        const tile = event.target?.closest?.(".chat-media-container[data-raw-index]");
        const rawIndex = tile ? Number(tile.dataset.rawIndex) : undefined;
        pressTimer = setTimeout(() => { pressTimer = null; openMessageActions(targetId, pointX, pointY, Number.isInteger(rawIndex) && rawIndex >= 0 ? rawIndex : undefined); }, 480);
      };
      const cancelPress = () => { if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; } };
      bubble.addEventListener("touchstart", startPress, { passive: true });
      bubble.addEventListener("touchend", cancelPress);
      bubble.addEventListener("touchmove", cancelPress);
      bubble.addEventListener("mousedown", startPress);
      bubble.addEventListener("mouseup", cancelPress);
      bubble.addEventListener("mouseleave", cancelPress);
      bubble.addEventListener("contextmenu", (event) => event.preventDefault());
    });

    if (options.preserveScroll) chatMessagesBody.scrollTop = Math.min(previousTop, chatMessagesBody.scrollHeight);
    else if (nearBottom || !chatMessagesBody.dataset.rendered) chatMessagesBody.scrollTo({ top: chatMessagesBody.scrollHeight, behavior: chatMessagesBody.dataset.rendered ? "smooth" : "auto" });
    chatMessagesBody.dataset.rendered = "true";
    window.dispatchEvent(new CustomEvent("netchat:messages-rendered", { detail: { conversationId, snapshot } }));

    // Read only counts while the app is actually on screen, and respects the Read receipts setting.
    if (unreadDocs.length > 0 && !document.hidden) {
      const receipts = window.netChatUserData?.privacy?.readReceipts !== false;
      const sent = (window.__ncReadSent = window.__ncReadSent || new Set());
      const fresh = receipts ? unreadDocs.filter((d) => !sent.has(d.ref.path)) : [];
      fresh.forEach((d) => { sent.add(d.ref.path); updateDoc(d.ref, { status: "read", readAt: serverTimestamp() }).catch((error) => { sent.delete(d.ref.path); console.warn("Read receipt update denied:", error); }); });
      // The unread badge clears even when read receipts are off.
      const update = {};
      if (chatState?.unreadCount?.[myUid] > 0) update[`unreadCount.${myUid}`] = 0;
      if (fresh.some((d) => d.id === chatState?.lastMessageId)) update.lastMessageStatus = "read";
      if (Object.keys(update).length) updateDoc(doc(window.netChatDB, "chats", conversationId), update).catch((error) => console.warn("Chat read state update denied:", error));
    }
  };

  // "Load earlier messages" is the first item INSIDE the conversation, on the chat background itself.
  const placeLoadEarlier = (snapshot) => {
    const body = document.getElementById("chatMessagesBody");
    if (!body) return;
    document.getElementById("ncLoadEarlier")?.remove();
    const more = snapshot.size >= messagePage.size && !messagePage.reachedCleared;
    // Older messages that are all expired or deleted show nothing: keep going until something appears.
    if (messagePage.wanted !== null && more && messagePage.visible <= messagePage.wanted) {
      messagePage.size += 120;
      return listenToConversationMessages(conversationId);
    }
    if (messagePage.fromBottom !== null) body.scrollTop = body.scrollHeight - messagePage.fromBottom;
    if (!snapshot.metadata.fromCache || !navigator.onLine) messagePage.wanted = messagePage.fromBottom = null;
    if (!more) return;
    const button = Object.assign(document.createElement("button"), { id: "ncLoadEarlier", type: "button", textContent: "Load earlier messages" });
    button.style.cssText = "align-self:center;flex:none;display:block;margin:4px auto 10px;padding:7px 16px;border-radius:16px;border:0;background:rgba(32,48,66,.88);color:#cfe8ff;font:600 13px system-ui,sans-serif";
    button.onclick = () => {
      button.textContent = "Loading…";
      button.disabled = true;
      messagePage.wanted = messagePage.visible;
      messagePage.fromBottom = body.scrollHeight - body.scrollTop;
      messagePage.size += 60;
      listenToConversationMessages(conversationId);
    };
    body.prepend(button);
  };

  const stopMessages = onSnapshot(messagesQuery, { includeMetadataChanges: true }, (snapshot) => {
    renderSnapshot(snapshot).then(() => { if (activeConversationId === conversationId) placeLoadEarlier(snapshot); }).catch((error) => { console.error("Message rendering failed:", error); toast("Some messages could not be displayed"); }); }, (error) => {
    console.error(`NetChat message listener failed for chats/${conversationId}/messages:`, error);
    toast(`Could not load messages (${error.code || "Firestore error"}). Check chat participant rules.`);
  });
  // Live chat document: per-user clear markers, mute, disappearing-message settings, requests and themes.
  const stopChatDoc = onSnapshot(doc(window.netChatDB, "chats", conversationId), (chatSnapshot) => {
    if (activeConversationId !== conversationId) return;
    const data = chatSnapshot.exists() ? chatSnapshot.data({ serverTimestamps: "estimate" }) : null;
    chatDocState = data;
    window.netChatActiveChatDoc = data;
    window.netChatActiveChatDocId = conversationId;
    const timerPeer = !activeTargetUser || activeTargetUser.isGroup || activeTargetUser.type === "group" ? null : (activeTargetUser.theNewCreatedUser || activeTargetUser.uid);
    window.netChatPaintChat(data, timerPeer, activeTargetUser?.userFullname);
    if (data && activeChatData) Object.assign(activeChatData, data);
    window.dispatchEvent(new CustomEvent("netchat:chatdoc", { detail: { conversationId, data } }));
    // A redraw replaces the whole list, so "Load earlier messages" has to be put back each time.
    if (lastSnapshot) renderSnapshot(lastSnapshot, { preserveScroll: true }).then(() => { if (activeConversationId === conversationId) placeLoadEarlier(lastSnapshot); }).catch((error) => console.warn("Re-render after chat settings change failed:", error));
  }, (error) => { chatDocState = chatDocState === undefined ? null : chatDocState; console.warn("Chat settings listener failed:", error); });
  // Re-evaluate disappearing-message timers while the chat is open.
  const expiryTimer = setInterval(() => {
    if (activeConversationId !== conversationId || !lastSnapshot) return;
    if (Number(chatDocState?.disappearingSeconds) > 0 || lastSnapshot.docs.some((d) => d.data().expiresAt)) {
      renderSnapshot(lastSnapshot, { preserveScroll: true }).then(() => placeLoadEarlier(lastSnapshot)).catch(() => {});
    }
  }, 5000);
  messagesUnsubscribe = () => { stopMessages(); stopChatDoc(); clearInterval(expiryTimer); if (window.netChatActiveChatDocId === conversationId) { window.netChatActiveChatDoc = null; window.netChatActiveChatDocId = null; } };
}

// Update the open chat's header the moment the other person changes privacy or either side blocks.
window.addEventListener("netchat:peer-changed", async (event) => {
  const { uid, key } = event.detail;
  const peer = activeTargetUser && !activeTargetUser.isGroup ? (activeTargetUser.theNewCreatedUser || activeTargetUser.uid) : null;
  if (!activeConversationId || uid !== peer) return;
  const profile = await getSenderProfile(uid);
  activeTargetUser.profileImage = profile.profileImage;
  const avatar = document.getElementById("chatUserAvatar");
  if (avatar) avatar.src = profile.profileImage || "default-avatar.png";
  if (["lastSeen", "contact", "iBlocked", "theyBlocked"].includes(key)) {
    const status = document.getElementById("chatUserStatus");
    if (status) status.textContent = "";
    listenToUserPresence(uid);
  }
});

let currentPresenceUnsubscribe = null;
let currentTypingUnsubscribe = null;

async function listenToUserPresence(userId) {
  if (currentPresenceUnsubscribe) {
    currentPresenceUnsubscribe();
    currentPresenceUnsubscribe = null;
  }

  const userRef = doc(window.netChatDB, "user", userId);
  const userSnapshot = await getDoc(userRef);
  if (!userSnapshot.exists()) return;

  const userData = userSnapshot.data();
  let lastSeenPrivacy = userData.privacy?.lastSeen || "Everyone";
  if (peerBlocked(userId)) lastSeenPrivacy = "Nobody";
  if (lastSeenPrivacy === "My Contacts" || lastSeenPrivacy === "Contacts") {
    const viewerUid = window.netChatAuthUser?.uid;
    if (!viewerUid) lastSeenPrivacy = "Nobody";
    const relationship = viewerUid ? await getContactRelationship(viewerUid).catch(() => "none") : "none";
    const theyHaveMe = viewerUid ? await getDoc(doc(window.netChatDB, "user", userId, "contacts", viewerUid)).catch(() => null) : null;
    if (!theyHaveMe?.exists()) lastSeenPrivacy = "Nobody";
  }

  const statusElement = document.getElementById("chatUserStatus");
  if (!statusElement) return;

  if (lastSeenPrivacy === "Nobody") {
    statusElement.textContent = "";
    return;
  }

  const presenceRef = ref(window.netChatRealtimeDB, `presence/${userId}`);

  currentPresenceUnsubscribe = onValue(presenceRef, (snapshot) => {
    const presenceData = snapshot.val();

    if (!presenceData) {
      statusElement.textContent = "";
      return;
    }

    if (presenceData.online === true) {
      statusElement.textContent = "online";
      return;
    }

    if (presenceData.lastSeen) {
      const lastSeenDate = new Date(presenceData.lastSeen);
      statusElement.textContent = `last seen ${lastSeenDate.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
    }
  });
}

function listenToTypingStatus(conversationId, otherUserId) {
  if (currentTypingUnsubscribe) {
    currentTypingUnsubscribe();
    currentTypingUnsubscribe = null;
  }

  const typingRef = ref(window.netChatRealtimeDB, `typing/${conversationId}/${otherUserId}`);

  currentTypingUnsubscribe = onValue(typingRef, (snapshot) => {
    const value = snapshot.val();
    const isTyping = value === true || (value?.active === true && Date.now() - Number(value.updatedAt || 0) < 6000);
    const statusElement = document.getElementById("chatUserStatus");
    if (!statusElement) return;

    if (isTyping) {
      statusElement.textContent = "typing...";
    } else {
      listenToUserPresence(otherUserId);
    }
  });
}

async function markMessagesAsRead(conversationId) {
  if (!conversationId || document.hidden) return;
  const me = window.netChatAuthUser.uid;
  const chatRef = doc(window.netChatDB, "chats", conversationId);
  const chat = (await getDoc(chatRef)).data();
  if (!chat) return;
  if (chat.unreadCount?.[me] > 0) await updateDoc(chatRef, { [`unreadCount.${me}`]: 0 });
  if (window.netChatUserData?.privacy?.readReceipts === false) return;
  // Only messages not yet read are fetched, not the whole history.
  const unread = await getDocs(query(collection(chatRef, "messages"), where("status", "in", ["sent", "delivered"])));
  for (const message of unread.docs) {
    if (message.data().senderId === me) continue;
    await updateDoc(message.ref, { status: "read", readAt: serverTimestamp() });
    if (message.id === chat.lastMessageId) await updateDoc(chatRef, { lastMessageStatus: "read" });
  }
}

// Coming back to an open chat marks what arrived while the app was in the background.
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && activeConversationId) markMessagesAsRead(activeConversationId).catch((error) => console.warn("Read state could not be updated:", error));
});

async function syncPendingMessagesToDelivered() {
  const currentUserId = window.netChatAuthUser.uid;
  const chatsRef = collection(window.netChatDB, "chats");
  const chatsQuery = query(chatsRef, where("participants", "array-contains", currentUserId));
  const chatsSnapshot = await getDocs(chatsQuery);

  for (const chatDoc of chatsSnapshot.docs) {
    const messagesRef = collection(window.netChatDB, "chats", chatDoc.id, "messages");
    const messagesSnapshot = await getDocs(messagesRef);

    for (const messageDoc of messagesSnapshot.docs) {
      const messageData = messageDoc.data({ serverTimestamps: "estimate" });
      const isIncoming = messageData.senderId !== currentUserId;

      if (isIncoming && messageData.status === "sent") {
        await updateDoc(messageDoc.ref, { status: "delivered", deliveredAt: serverTimestamp() });

        if (chatDoc.data().lastMessageId === messageDoc.id) {
          await updateDoc(chatDoc.ref, { lastMessageStatus: "delivered" });
        }
      }
    }
  }
}

function listenForIncomingMessages() {
  const currentUserId = window.netChatAuthUser.uid;
  const chatsRef = collection(window.netChatDB, "chats");
  const chatsQuery = query(chatsRef, where("participants", "array-contains", currentUserId));
  const messageListeners = new Map();

  onSnapshot(chatsQuery, (snapshot) => {
    snapshot.docChanges().forEach((change) => {
      const conversationId = change.doc.id;

      if (change.doc.data()?.groupDeleted === true || change.type === "removed") {
        const unsubscribe = messageListeners.get(conversationId);
        if (unsubscribe) {
          unsubscribe();
          messageListeners.delete(conversationId);
        }
        return;
      }

      if (messageListeners.has(conversationId)) return;

      // A chat created on this device appears here before the server has it, and listening to it then is refused.
      // Retry a few times, otherwise that chat never gets delivery ticks until the app is reloaded.
      const listen = (attempt) => {

      const messagesRef = collection(window.netChatDB, "chats", conversationId, "messages");
      const messagesQuery = query(messagesRef, where("status", "==", "sent"));

      const unsubscribe = onSnapshot(messagesQuery, async (messagesSnapshot) => {
        for (const messageDoc of messagesSnapshot.docs) {
          const messageData = messageDoc.data({ serverTimestamps: "estimate" });
          if (messageData.senderId === currentUserId) continue;

          const isViewingThisChat = activeConversationId === conversationId && !document.hidden
            && window.netChatUserData?.privacy?.readReceipts !== false;

          try {
            if (isViewingThisChat) {
              if (window.netChatUserData?.privacy?.readReceipts !== false) await updateDoc(messageDoc.ref, { status: "read", readAt: serverTimestamp() });
              await updateDoc(doc(window.netChatDB, "chats", conversationId), {
                [`unreadCount.${currentUserId}`]: 0,
                ...(window.netChatUserData?.privacy?.readReceipts !== false ? { lastMessageStatus: "read" } : {})
              });
            } else {
              await updateDoc(messageDoc.ref, { status: "delivered", deliveredAt: serverTimestamp() });
              await updateDoc(doc(window.netChatDB, "chats", conversationId), {
                lastMessageStatus: "delivered"
              });
            }
          } catch (writeError) {
            console.warn(`Could not update delivery/read state for ${conversationId}/${messageDoc.id}:`, writeError);
          }
        }
      }, (error) => {
        // Only retry while this is still the current listener: it is removed from the map when you leave the chat.
        if (messageListeners.get(conversationId) !== unsubscribe) return;
        if (attempt >= 3) { console.error(`Incoming-message listener failed for chats/${conversationId}/messages:`, error); return; }
        setTimeout(() => { if (messageListeners.get(conversationId) === unsubscribe) listen(attempt + 1); }, 1500 * (attempt + 1));
      });

      messageListeners.set(conversationId, unsubscribe);
      };
      listen(0);
    });
  }, (error) => {
    console.error("Incoming chat listener failed for chats:", error);
    toast(`Chat sync failed (${error.code || "Firestore error"}). Check the Firestore rules.`);
  });
}

let netChatSystemItems = [];

function renderNetChatSystemCard() {
  if (!chatList) return;

  const existingCard = chatList.querySelector(".netchat-system-card");
  if (existingCard) existingCard.remove();

  const activeSystemItems = netChatSystemItems.filter(item => item.resolved !== true);
  if (!activeSystemItems.length) return;

  const latestItem = [...activeSystemItems].sort((a, b) => {
    const aTime = a.createdAt?.toMillis?.() || 0;
    const bTime = b.createdAt?.toMillis?.() || 0;
    return bTime - aTime;
  })[0];

  const unreadCount = activeSystemItems.filter(item => item.read !== true).length;

  const card = document.createElement("div");
  card.className = "chat-card netchat-system-card";

  card.innerHTML = `
    <div class="netchat-system-card-avatar">
      <span class="material-symbols-outlined">verified</span>
    </div>
    <div class="chat-info">
      <h3>NetChat</h3>
      <p>${escapeHTML(
        latestItem.type === "contact_request"
          ? "Someone sent you a contact request"
          : (latestItem.title || "You have a new NetChat message")
      )}</p>
    </div>
    <div class="chat-right">
      ${unreadCount > 0 ? `<span class="badge">${unreadCount}</span>` : ""}
    </div>
  `;

  card.addEventListener("click", () => openNetChatSystem());
  chatList.prepend(card);
}

if (!window.netChatToast) {
  window.netChatToast = (message) => {
    let t = document.getElementById("ncGlobalToast");
    if (!t) { t = document.createElement("div"); t.id = "ncGlobalToast"; t.setAttribute("role", "status"); document.body.appendChild(t); }
    t.textContent = message; t.classList.add("show");
    clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove("show"), 2800);
    return true;
  };
}
const nsmDismissing = new Set();
const NSM_ICONS = { announcement: "campaign", warning: "warning", restriction: "gpp_maybe", restoration: "lock_open", support_reply: "support_agent", report_update: "flag", invitation: "group_add", verification: "verified", admin_message: "mail" };
const NSM_LABEL = { invitation: "NetChat invitation" };
let nsmRenderTick = 0;

/* Dismiss: animate immediately (fade + lift + collapse, ~220 ms), save to THIS user's own inbox record
 * (resolved:true — the original message is never deleted and other users/messages are untouched),
 * and bring the card back with a message if saving fails. */
function nsmDismiss(card, item) {
  if (nsmDismissing.has(item.id) || !window.netChatAuthUser) return;
  nsmDismissing.add(item.id);
  const h = card.offsetHeight;
  card.style.height = h + "px";
  void card.offsetHeight;
  card.classList.add("nsm-leaving");
  card.style.height = "0px";
  const done = updateDoc(doc(window.netChatDB, "systemInbox", window.netChatAuthUser.uid, "items", item.id), { resolved: true, resolvedAt: serverTimestamp(), read: true });
  const anim = new Promise((r) => setTimeout(r, 230));
  done.then(async () => { await anim; card.remove(); nsmDismissing.delete(item.id); item.resolved = true;
      if (!document.querySelector("#netChatSystemBody .netchat-system-item")) renderNetChatSystemItems(); })
    .catch((e) => {
      console.error("Could not dismiss message:", e);
      nsmDismissing.delete(item.id);
      card.classList.remove("nsm-leaving"); card.style.height = "";
      window.netChatToast?.("Couldn't dismiss this message. Please try again.");
    });
}

function nsmTime(item) {
  const d = item.createdAt?.toDate ? item.createdAt.toDate() : null;
  return d ? d.toLocaleString([], { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
}

function nsmOfficialCard(item) {
  const wrap = document.createElement("div");
  wrap.className = "netchat-system-item nsm-item"; wrap.dataset.id = item.id;
  const isInvite = item.type === "invitation";
  wrap.innerHTML = `<article class="nsm-card nsm-${escapeHTML(item.type)}">
    <header class="nsm-head">
      <span class="nsm-icon"><span class="material-symbols-outlined">${NSM_ICONS[item.type] || "campaign"}</span></span>
      <div class="nsm-headcopy"><span class="nsm-tag">${isInvite ? "NetChat invitation" : "Official NetChat message"}</span><h4 class="nsm-title">${escapeHTML(item.title || "NetChat")}</h4></div>
    </header>
    ${isInvite ? `<div class="nsm-from"><img class="nsm-from-av" src="default-avatar.png" alt="" width="36" height="36"><span class="nsm-from-name">From a NetChat contact</span></div>` : ""}
    <div class="nsm-body">${linkifyMessageText(item.body || "")}</div>
    <footer class="nsm-foot"><time class="nsm-time">${escapeHTML(nsmTime(item))}</time>
      <div class="nsm-actions">${isInvite ? `<button type="button" class="nsm-btn nsm-btn-primary" data-forward><span class="material-symbols-outlined">share</span>Share onward</button>` : ""}<button type="button" class="nsm-btn" data-dismiss><span class="material-symbols-outlined">done</span>Dismiss</button></div></footer>
  </article>`;
  wrap.querySelector("[data-dismiss]").addEventListener("click", () => nsmDismiss(wrap, item));
  if (isInvite) {
    wrap.querySelector("[data-forward]").addEventListener("click", async () => {
      // The text still contains the ORIGINAL sender's link, so referral ownership never changes when forwarded.
      try { if (navigator.share) { await navigator.share({ title: "NetChat invitation", text: item.body }); return; } } catch (e) { if (e.name === "AbortError") return; }
      try { await navigator.clipboard.writeText(item.body); window.netChatToast?.("Invitation copied"); } catch { prompt("Copy the invitation:", item.body); }
    });
    if (item.fromUid) getDoc(doc(window.netChatDB, "user", item.fromUid)).then((snap) => {
      if (!snap.exists()) return; const u = snap.data();
      const img = wrap.querySelector(".nsm-from-av"); if (img && /^https?:/.test(u.profileImage || "")) img.src = u.profileImage;
      const nm = wrap.querySelector(".nsm-from-name"); if (nm) nm.textContent = `From ${u.userFullname || "a NetChat contact"}`;
    }).catch(() => {});
  }
  if (item.read !== true) updateDoc(doc(window.netChatDB, "systemInbox", window.netChatAuthUser.uid, "items", item.id), { read: true }).catch(() => {});
  return wrap;
}

async function nsmContactCard(item) {
  const senderSnap = await getDoc(doc(window.netChatDB, "user", item.fromUid));
  if (!senderSnap.exists()) return null;
  const sender = senderSnap.data();
  const requestCard = document.createElement("div");
  requestCard.className = "netchat-system-item nsm-item"; requestCard.dataset.id = item.id;
  requestCard.innerHTML = `
    <div class="netchat-request-card">
      <div class="netchat-request-header">
        <div class="netchat-request-avatar"><img src="${escapeHTML(sender.profileImage || 'default-avatar.png')}" alt="User Avatar" /><div class="netchat-avatar-badge"><span class="material-symbols-outlined">add</span></div></div>
        <div class="netchat-request-content"><div class="netchat-request-tag"><span class="material-symbols-outlined">person_add</span>Contact Request</div>
          <h4>${escapeHTML(sender.userFullname || "NetChat User")}</h4><p>wants to add you to their contacts.</p></div>
      </div>
      <div class="netchat-request-actions">
        <button type="button" class="netchat-accept-btn" data-request-id="${escapeHTML(item.requestId || item.id)}"><span class="material-symbols-outlined">check</span>Accept</button>
        <button type="button" class="netchat-decline-btn" data-request-id="${escapeHTML(item.requestId || item.id)}"><span class="material-symbols-outlined">close</span>Decline</button>
      </div></div>`;
  const finish = async (fn, btn) => { if (btn.disabled) return; btn.disabled = true; const ok = await fn(btn.dataset.requestId); if (ok) { requestCard.remove(); renderNetChatSystemItems(); } else btn.disabled = false; };
  requestCard.querySelector(".netchat-accept-btn").addEventListener("click", (e) => finish(acceptContactRequest, e.currentTarget));
  requestCard.querySelector(".netchat-decline-btn").addEventListener("click", (e) => finish(declineContactRequest, e.currentTarget));
  return requestCard;
}

/* Incremental: existing cards stay in place; only new items are added and gone items removed. */
async function renderNetChatSystemItems() {
  const body = document.getElementById("netChatSystemBody");
  if (!body) return;
  const tick = ++nsmRenderTick;
  const visible = netChatSystemItems
    .filter((item) => item.resolved !== true && !nsmDismissing.has(item.id))
    .sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0));
  const keep = new Set(visible.map((i) => i.id));
  body.querySelectorAll(".netchat-system-item[data-id]").forEach((el) => { if (!keep.has(el.dataset.id) && !el.classList.contains("nsm-leaving")) el.remove(); });
  body.querySelector(".netchat-system-empty")?.remove();
  body.querySelectorAll(":scope > :not(.netchat-system-item)").forEach((el) => el.remove());
  for (const item of visible) {
    if (body.querySelector(`.netchat-system-item[data-id="${CSS.escape(item.id)}"]`)) continue;
    let card = null;
    if (item.type === "contact_request") card = await nsmContactCard(item);
    else if (["announcement", "warning", "restriction", "restoration", "support_reply", "report_update", "invitation", "verification", "admin_message"].includes(item.type)) card = nsmOfficialCard(item);
    if (tick !== nsmRenderTick && body.querySelector(`.netchat-system-item[data-id="${CSS.escape(item.id)}"]`)) continue;   // a newer render added it
    if (card) body.appendChild(card);
  }
  visible.forEach((item) => { const el = body.querySelector(`.netchat-system-item[data-id="${CSS.escape(item.id)}"]`); if (el) body.appendChild(el); });
  if (!body.querySelector(".netchat-system-item")) {
    body.innerHTML = `<div class="netchat-system-empty"><span class="material-symbols-outlined">verified</span><p>No new messages from NetChat.</p></div>`;
  }
}

// Global Chat Initialization
window.netChatUserReady.then(() => {
  refreshStatusFeed();
  console.log("AUTH USER:", window.netChatAuthUser);

  const currentUserId = window.netChatAuthUser.uid;

  const systemInboxRef = collection(window.netChatDB, "systemInbox", currentUserId, "items");

  onSnapshot(systemInboxRef, (snapshot) => {
    netChatSystemItems = snapshot.docs.map((systemDoc) => ({
      id: systemDoc.id,
      ...systemDoc.data()
    }));
    console.log("NetChat system inbox:", netChatSystemItems);
    renderNetChatSystemCard();
    if (document.getElementById("netChatSystemBody")?.offsetParent) renderNetChatSystemItems();
  }, (error) => {
    console.error("NetChat system inbox listener failed:", error);
  });

  const presenceRef = ref(window.netChatRealtimeDB, `presence/${currentUserId}`);
  const connectedRef = ref(window.netChatRealtimeDB, ".info/connected");

  onValue(connectedRef, async (snapshot) => {
    if (snapshot.val() !== true) return;
    // A linked device must not overwrite the owner's presence (the owner's own device is authoritative).
    if (window.netChatLinkedDevice) return;

    await onDisconnect(presenceRef).set({
      online: false,
      lastSeen: rtdbServerTimestamp()
    });

    await set(presenceRef, {
      online: true,
      lastSeen: rtdbServerTimestamp()
    });
  });

  // Delivery/read listeners (one per chat) wait until the chat list is on screen, or 8 s at most.
  const waitedSince = Date.now();
  const startIncoming = () => (window.netChatChatsDrawn || Date.now() - waitedSince > 8000) ? listenForIncomingMessages() : setTimeout(startIncoming, 500);
  startIncoming(); // also marks waiting messages as delivered, without downloading every old message
  listenForIncomingCalls();

  const chatsRef = collection(window.netChatDB, "chats");
  const chatsQuery = query(chatsRef, where("participants", "array-contains", currentUserId));

  // One slow or failed lookup must never hold back the whole chat list.
  let archiveChecked = false;
  let listTick = 0, latestChats = null, redrawTimer = null;
  const pending = new Map();
  const redrawSoon = () => { clearTimeout(redrawTimer); redrawTimer = setTimeout(() => renderChatList(latestChats), 150); };
  const soon = (promise) => Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(undefined), 1200))]);
  const lookupPerson = (otherUserId) => {
    if (pending.has(otherUserId)) return pending.get(otherUserId);
    const job = (async () => {
      const snap = await fastDoc(doc(window.netChatDB, "user", otherUserId));
      if (!snap.exists()) return null;
      const person = { ...snap.data(), ...(await getSenderProfile(otherUserId)), uid: otherUserId, isGroup: false };
      // A user who blocked the signed-in account must not expose their profile photo in this chat list.
      return person;
    })();
    pending.set(otherUserId, job);
    job.then(() => pending.delete(otherUserId), () => pending.delete(otherUserId));
    return job;
  };
  const placeholderPerson = (uid) => {
    let name = "";
    try { name = JSON.parse(localStorage.getItem(`nx:profile:${uid}`) || "null")?.userFullname || ""; } catch (_) {}
    return { uid, userFullname: name || "NetChat User", profileImage: "", isGroup: false }; // no photo until privacy is checked
  };

  window.addEventListener("netchat:peer-changed", () => { if (latestChats) redrawSoon(); });
  window.addEventListener("netchat:timer-changed", () => { if (latestChats) redrawSoon(); });
  if (chatList && !chatList.children.length) chatList.innerHTML = skeletonRows(6);

  const renderChatList = async (snapshot) => {
    const tick = ++listTick;
    let archiveStates = new Map();
    try {
      const archivedRef = collection(window.netChatDB, "user", currentUserId, "archivedChats");
      let archivedSnapshot = await getDocsFromCache(archivedRef);
      const fresh = getDocs(archivedRef);
      fresh.catch(() => {});
      if (archivedSnapshot.empty && navigator.onLine && !archiveChecked) {
        archiveChecked = true; // wait for the server once, not on every redraw
        const quick = await soon(fresh);
        if (quick) archivedSnapshot = quick;
        else fresh.then((late) => { if (!late.empty) redrawSoon(); }).catch(() => {});
      }
      archivedSnapshot.docs.forEach((archiveDoc) => archiveStates.set(archiveDoc.id, archiveDoc.data()));
    } catch (error) { console.warn("Archive state could not be loaded:", error); }
    const chatDataPromises = snapshot.docs.map(async (chatDoc) => {
      const chatData = chatDoc.data();
      if (chatData.groupDeleted === true) return null;
      const archive = archiveStates.get(chatDoc.id);
      if (archive && !archive.deletedAt) return null;
      if (archive?.deletedAt && (!chatData.lastMessageAt || (chatData.lastMessageAt.toMillis?.() || 0) <= (archive.deletedAt.toMillis?.() || 0))) return null;
      const participants = Array.isArray(chatData.participants) ? chatData.participants : [];
      const otherUserId = participants.find((uid) => uid !== currentUserId);
      if (chatData.isGroup || chatData.type === "group") {
        return {
          chatId: chatDoc.id,
          chatData,
          otherUserData: {
            ...chatData,
            uid: otherUserId || chatDoc.id,
            userFullname: chatData.groupName || chatData.name || "Group chat",
            profileImage: chatData.groupImage || "",
            isGroup: true,
            participants,
            createdBy: chatData.createdBy,
            groupName: chatData.groupName || chatData.name || "Group chat"
          }
        };
      }
      if (!otherUserId) return null;

      const job = lookupPerson(otherUserId);
      let otherUserData;
      try {
        otherUserData = await soon(job);
        if (otherUserData === undefined) {
          job.then(redrawSoon, () => {});
          otherUserData = placeholderPerson(otherUserId);
        }
      } catch (error) {
        console.warn("Chat profile could not be loaded:", error);
        otherUserData = placeholderPerson(otherUserId);
      }
      if (!otherUserData) return null;

      return { chatId: chatDoc.id, chatData, otherUserData };
    });

    const resolvedChats = (await Promise.all(chatDataPromises)).filter(Boolean);
    if (tick !== listTick) return; // a newer update is already being drawn
    resolvedChats.sort((a, b) => Number((b.chatData.pinnedBy || []).includes(currentUserId)) - Number((a.chatData.pinnedBy || []).includes(currentUserId)) || ((b.chatData.lastMessageAt?.toMillis?.() || 0) - (a.chatData.lastMessageAt?.toMillis?.() || 0)));

    if (activeConversationId && !resolvedChats.some((c) => c.chatId === activeConversationId) && !(archiveStates.get(activeConversationId) && !archiveStates.get(activeConversationId).deletedAt)) {
      if (messagesUnsubscribe) { messagesUnsubscribe(); messagesUnsubscribe = null; }
      activeConversationId = null;
      activeTargetUser = null;
      const activeChatScreen = document.getElementById("chatScreen");
      if (activeChatScreen) activeChatScreen.style.display = "none";
    }

    chatList.innerHTML = "";

    resolvedChats.forEach(({ chatId, chatData, otherUserData }) => {
      const chatCard = document.createElement("div");
      chatCard.dataset.conversationId = chatId;
      chatCard.className = `chat-card${(chatData.pinnedBy || []).includes(currentUserId) ? " is-pinned" : ""}${isChatMutedForUser(chatData, currentUserId) ? " is-muted" : ""}`;
      chatCard.tabIndex = 0;
      chatCard.setAttribute("role", "button");
      chatCard.setAttribute("aria-label", `Open chat with ${otherUserData.userFullname || "NetChat User"}`);
      chatCard.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); openConversation(otherUserData, chatId); } });
      chatCard.dataset.isGroup = String(!!otherUserData.isGroup);
      const isFavoriteInitially = chatData.favorites?.[currentUserId] === true || chatData.favoriteBy?.includes?.(currentUserId) || chatData.favouriteBy?.includes?.(currentUserId);
      chatCard.dataset.isFavorite = String(!!isFavoriteInitially);

      const unread = chatData.unreadCount?.[currentUserId] || 0;
      const clearedAt = chatData.clearedFor?.[currentUserId];
      const lastAt = chatData.lastMessageAt;
      const clearedLastMessage = !!(clearedAt && lastAt &&
        typeof clearedAt.toMillis === "function" &&
        typeof lastAt.toMillis === "function" &&
        clearedAt.toMillis() >= lastAt.toMillis());
      const lastMessageHiddenForMe = !!(chatData.lastMessageId &&
        chatData.hiddenLastMessageFor?.[currentUserId] === chatData.lastMessageId);
      // The preview must not keep showing a message whose disappearing timer has run out.
      const sentMs = chatData.lastMessageAt?.toMillis?.() || 0;
      const secs = Number(chatData.disappearingSeconds || 0);
      const counted = secs > 0 && sentMs >= Number(chatData.disappearingSince || 0) - 60000;
      const disappeared = counted && !!sentMs && sentMs + secs * 1000 <= Date.now();
      const previewText = clearedLastMessage || disappeared
        ? "No messages yet"
        : (lastMessageHiddenForMe ? "Message deleted for you" : (chatData.lastMessage || ""));

      chatCard.innerHTML = `
        <img src="${escapeHTML(otherUserData.profileImage || "default-avatar.png")}" alt="User Avatar">
        <div class="chat-info">
          <h3>${escapeHTML(otherUserData.userFullname || "NetChat User")}<span class="vb-slot" data-vk="${escapeHTML(otherUserData.isGroup ? "group_" + chatId : "user_" + (otherUserData.uid || ""))}"></span></h3>
          <p>
            ${
              !clearedLastMessage && !lastMessageHiddenForMe && chatData.lastMessageSenderId === currentUserId
                ? `<span class="material-symbols-outlined msg-status ${chatData.lastMessageStatus}">
                     ${chatData.lastMessageStatus === "delivered" || chatData.lastMessageStatus === "read" ? "done_all" : "done"}
                   </span>`
                : ""
            }
            ${!clearedLastMessage && !disappeared && !lastMessageHiddenForMe && chatData.lastMessageSenderId !== currentUserId && !/^([\p{Extended_Pictographic}↩]|This message was deleted$|Group created$)/u.test(previewText)
              ? `<span data-tr-preview="${escapeHTML(previewText.slice(0, 200))}">${escapeHTML(previewText)}</span>`
              : escapeHTML(previewText)}
          </p>
        </div>
        <div class="chat-right">
          <span>${formatChatTime(chatData.lastMessageAt)}</span>
          ${unread > 0 ? `<span class="badge">${unread}</span>` : ""}
        </div>
      `;
      window.netChatTimerBadge(chatCard, chatData);
      if (counted && sentMs && !disappeared) chatCard.dataset.expires = sentMs + secs * 1000;

      const favoriteButton = document.createElement("button");
      favoriteButton.type = "button";
      favoriteButton.className = "chat-favorite-toggle";
      favoriteButton.title = isFavoriteInitially ? "Remove from favourites" : "Add to favourites";
      favoriteButton.innerHTML = `<span class="material-symbols-outlined">${isFavoriteInitially ? "star" : "star_outline"}</span>`;
      favoriteButton.addEventListener("click", async (event) => {
        event.preventDefault(); event.stopPropagation();
        const next = chatCard.dataset.isFavorite !== "true";
        try {
          await updateDoc(doc(window.netChatDB, "chats", chatId), { [`favorites.${currentUserId}`]: next });
          chatCard.dataset.isFavorite = String(next);
          favoriteButton.title = next ? "Remove from favourites" : "Add to favourites";
          favoriteButton.innerHTML = `<span class="material-symbols-outlined">${next ? "star" : "star_outline"}</span>`;
          applyChatListFilters();
        } catch (error) { console.error("Could not update favourite", error); toast("Could not save favourite. Check Firestore rules."); }
      });
      chatCard.appendChild(favoriteButton);

      let pressTimer = null;
      let holdReady = false;
      let gestureActive = false;
      let suppressChatClick = false;
      let pointerStartX = 0;
      let pointerStartY = 0;
      let currentDx = 0;
      let originalHeight = 0;

      const showUndoArchive = (restore) => {
        document.querySelector(".nc-archive-undo")?.remove();
        const bar = document.createElement("div");
        bar.className = "nc-archive-undo";
        bar.innerHTML = `<span>Chat archived</span><button type="button">Undo</button>`;
        document.body.appendChild(bar);
        let closed = false;
        const timer = setTimeout(() => { if (!closed) bar.remove(); }, 5000);
        bar.querySelector("button").addEventListener("click", async () => {
          if (closed) return;
          closed = true; clearTimeout(timer);
          restore(); bar.remove();
          try {
            await deleteDoc(doc(window.netChatDB, "user", currentUserId, "archivedChats", chatId));
            bar.remove();
            toast("Chat restored");
          } catch (error) {
            console.error("Undo archive failed:", error);
            toast("Could not restore chat. Check your connection.");
            bar.remove();
          }
        });
      };

      const archiveThisChat = async () => {
        const archiveRef = doc(window.netChatDB, "user", currentUserId, "archivedChats", chatId);
        const card = chatCard;
        const height = card.getBoundingClientRect().height;
        card.style.setProperty("--archive-height", `${height}px`);
        card.classList.add("chat-card-archiving");
        card.style.maxHeight = `${height}px`;
        requestAnimationFrame(() => {
          card.style.maxHeight = "0px";
          card.style.marginBlock = "0";
          card.style.paddingBlock = "0";
          card.style.borderWidth = "0";
          card.style.opacity = "0";
          card.style.transform = "translateX(-110%)";
        });
        const next = card.nextSibling;
        let undone = false;
        const restore = () => {
          undone = true;
          card.classList.remove("chat-card-archiving");
          card.removeAttribute("style");
          if (!card.isConnected) chatList.insertBefore(card, next?.isConnected ? next : null);
        };
        showUndoArchive(restore);
        setTimeout(() => { if (!undone) card.remove(); }, 280);
        try {
          await setDoc(archiveRef, {
            chatId,
            title: otherUserData.userFullname || otherUserData.groupName || "Chat",
            lastMessage: chatData.lastMessage || "",
            archivedAt: serverTimestamp()
          });
        } catch (error) {
          console.error("Archive failed:", error);
          restore();
          document.querySelector(".nc-archive-undo")?.remove();
          toast("Could not archive chat. Check your connection.");
        }
      };

      chatCard.addEventListener("pointerdown", (event) => {
        if (event.target.closest("button")) return;
        if (event.pointerType === "mouse" && event.button !== 0) return;
        pointerStartX = event.clientX;
        pointerStartY = event.clientY;
        currentDx = 0;
        holdReady = false;
        gestureActive = false;
        clearTimeout(pressTimer);
        pressTimer = setTimeout(() => {
          holdReady = true;
          gestureActive = true;
          originalHeight = chatCard.getBoundingClientRect().height;
          chatCard.classList.add("chat-card-dragging");
          try { chatCard.setPointerCapture(event.pointerId); } catch {}
        }, 240);
      });

      chatCard.addEventListener("pointermove", (event) => {
        if (!gestureActive) {
          if (Math.hypot(event.clientX - pointerStartX, event.clientY - pointerStartY) > 9) clearTimeout(pressTimer);
          return;
        }
        currentDx = Math.min(0, event.clientX - pointerStartX);
        chatCard.style.transform = `translate3d(${currentDx}px,0,0)`;
        chatCard.style.opacity = String(Math.max(.35, 1 - Math.abs(currentDx) / 360));
      });

      const finishChatGesture = async () => {
        clearTimeout(pressTimer);
        if (!gestureActive) return;
        gestureActive = false;
        chatCard.classList.remove("chat-card-dragging");
        suppressChatClick = true;
        if (currentDx < -Math.max(70, chatCard.getBoundingClientRect().width * .28)) {
          chatCard.style.transform = "translate3d(-105%,0,0)";
          await archiveThisChat();
        } else {
          chatCard.style.transform = "";
          chatCard.style.opacity = "";
        }
        setTimeout(() => { suppressChatClick = false; }, 350);
      };
      chatCard.addEventListener("pointerup", finishChatGesture);
      chatCard.addEventListener("pointercancel", finishChatGesture);
      chatCard.addEventListener("contextmenu", (event) => event.preventDefault());
      chatCard.addEventListener("click", (event) => {
        if (suppressChatClick) { event.preventDefault(); event.stopPropagation(); return; }
        openConversation(otherUserData, chatId);
      });

      chatList.appendChild(chatCard);
    });

    renderNetChatSystemCard();
    applyChatListFilters();
    window.netChatChatsDrawn = true; // hides the loading message
  };

  // Archive, restore and Undo redraw the list at once, without refreshing the app.
  onSnapshot(collection(window.netChatDB, "user", currentUserId, "archivedChats"),
    () => { if (latestChats) redrawSoon(); },
    (error) => console.warn("Archive listener failed:", error));

  onSnapshot(chatsQuery, (snapshot) => {
    latestChats = snapshot;
    renderChatList(snapshot).catch((error) => console.error("Chat list could not be drawn:", error));
  }, (error) => {
    window.netChatChatsDrawn = true;
    console.error("NetChat chat-list listener failed for chats where participants contains current user:", error);
    toast(`Chat list failed (${error.code || "Firestore error"}). Check the chats read rule.`);
  });
});

// Search and Modals
const fabWrapper = document.getElementById('fabWrapper');
const fabBtn = document.getElementById('fabBtn');
const closeSearchBtn = document.getElementById('closeSearchBtn');
const fabBackdrop = document.getElementById('fabBackdrop');
const userSearchInput = document.getElementById('userSearchingInput');
const closeProfileModal = document.getElementById("closeProfileModal");

if (closeProfileModal) {
  closeProfileModal.addEventListener("click", () => {
    document.getElementById("userProfileModal").classList.remove("active");
    document.getElementById("profileBackdrop").classList.remove("active");
  });
}

if (fabBtn) {
  fabBtn.addEventListener('click', () => {
    if (!fabWrapper || !userSearchInput) return;
    
    fabWrapper.classList.add('active');
    setTimeout(() => userSearchInput.focus(), 200);
  });
}

const closeSearch = () => {
  if (fabWrapper) fabWrapper.classList.remove('active');
  if (userSearchInput) userSearchInput.value = '';
};

if (closeSearchBtn) closeSearchBtn.addEventListener('click', closeSearch);
if (fabBackdrop) fabBackdrop.addEventListener('click', closeSearch);

/* Shared by manual NetChat-ID search and the QR scanner: opens the SAME profile card (contact request / message actions). Returns true when a profile was found. */
async function openProfileByNetChatID(searchValue) {
      if (!searchValue) return false;
      const usersRef = window.netChatCollection(window.netChatDB, "user");
      const searchQuery = window.netChatQuery(usersRef, window.netChatWhere("netChatID", "==", searchValue));
      const results = await window.netChatGetDocs(searchQuery);
      let found = false;

      results.forEach((doc) => {
        found = true;
        const userData = doc.data();

        activeTargetUser = { ...userData, uid: doc.id };

        const modalAvatar = document.getElementById("modalUserAvatar");
        if (modalAvatar) {
          modalAvatar.src = "default-avatar.png"; // shown only after privacy and blocking are checked
          getSenderProfile(doc.id).then((p) => { if (activeTargetUser?.uid === doc.id && p.profileImage) modalAvatar.src = p.profileImage; });
        }

        document.getElementById("modalNetchatId").textContent = userData.netChatID || "";
        document.getElementById("modalUserName").textContent = userData.userFullname || "NetChat User";
        window.NFVerify?.mark(document.getElementById("modalUserName"), "user_" + doc.id);
        document.getElementById("modalUserBio").textContent = userData.about || "No bio available yet.";

        document.getElementById("userProfileModal").classList.add("active");
        document.getElementById("profileBackdrop").classList.add("active");

        updateAddContactButton();
      });
      return found;
}
window.netChatOpenProfileByID = openProfileByNetChatID;

if (userSearchInput) {
  userSearchInput.addEventListener('keydown', async (event) => {
    if (event.key !== 'Enter') return;
    const value = userSearchInput.value.trim().toUpperCase(); // IDs are always capitals (NC123…)
    if (!value) return;
    try {
      if (!await openProfileByNetChatID(value)) toast("No user found with that NetChat ID");
    } catch (error) {
      console.error("User search failed:", error);
      toast("Search failed. Check your connection and try again.");
    }
  });
}

const btnAddContact = document.getElementById("btnAddContact");

async function updateAddContactButton() {
  if (!btnAddContact) return;

  const targetUser = activeTargetUser;
  if (!targetUser?.uid) return;

  const relationship = await getContactRelationship(targetUser.uid);

  if (relationship === "contact") {
    btnAddContact.querySelector(".btn-label").textContent = "Contact";
    btnAddContact.disabled = true;
    return;
  }

  if (relationship === "request_sent") {
    btnAddContact.querySelector(".btn-label").textContent = "Request Sent";
    btnAddContact.disabled = true;
    return;
  }

  if (relationship === "request_received") {
    btnAddContact.querySelector(".btn-label").textContent = "Respond to Request";
    btnAddContact.disabled = false;
    return;
  }

  btnAddContact.querySelector(".btn-label").textContent = "Add Contact";
  btnAddContact.disabled = false;
}

btnAddContact?.addEventListener("click", async () => {
  if (!activeTargetUser?.uid) return;

  const relationship = await getContactRelationship(activeTargetUser.uid);

  if (relationship === "none") {
    btnAddContact.disabled = true;
    btnAddContact.classList.add("is-loading");

    btnAddContact.innerHTML = `
      <span class="contact-spinner"></span>
      <span class="btn-label">Sending Request...</span>
    `;

    try {
      await sendContactRequest();
      btnAddContact.classList.remove("is-loading");
      btnAddContact.innerHTML = `
        <span class="material-symbols-outlined">person_add</span>
        <span class="btn-label">Request Sent</span>
      `;
    } catch (error) {
      console.error("Failed to send contact request:", error);
      btnAddContact.classList.remove("is-loading");
      btnAddContact.disabled = false;
      btnAddContact.innerHTML = `
        <span class="material-symbols-outlined">person_add</span>
        <span class="btn-label">Add Contact</span>
      `;
    }

    return;
  }

  if (relationship === "request_received") {
    openNetChatSystem();
  }
});

const btnMessage = document.getElementById("btnMessage");

if (btnMessage) {
  btnMessage.addEventListener("click", async () => {
    document.getElementById("userProfileModal").classList.remove("active");
    document.getElementById("profileBackdrop").classList.remove("active");
    closeSearch();
    if (!activeTargetUser) return;
    const targetUid = activeTargetUser.theNewCreatedUser || activeTargetUser.uid;
    await openConversation(activeTargetUser, createConversationId(window.netChatAuthUser.uid, targetUid), { focus: true });
  });
}

const closeChatBtn = document.getElementById("closeChatBtn");

if (closeChatBtn) {
  closeChatBtn.addEventListener("click", () => {
    setTypingStatus(false);
    clearTimeout(typingTimeout);

    cleanupConversationListeners();
    activeConversationId = null;
    activeTargetUser = null;
    activeChatData = null;
    window.dispatchEvent(new CustomEvent("netchat:chat-closed"));

    const chatScreen = document.getElementById("chatScreen");
    if (chatScreen) chatScreen.style.display = "none";
  });
}

// Typing Indicator Broadcaster & Send Message Handler
const messageInput = document.getElementById("messageInput");
const sendMsgBtn = document.getElementById("sendMsgBtn");
let typingTimeout = null;

function setTypingStatus(isTyping) {
  if (!activeConversationId || !window.netChatAuthUser) return;

  const currentUserId = window.netChatAuthUser.uid;
  const typingRef = ref(window.netChatRealtimeDB, `typing/${activeConversationId}/${currentUserId}`);
  const allowed = window.netChatUserData?.privacy?.typing !== false;
  set(typingRef, isTyping && allowed ? { active: true, updatedAt: Date.now() } : null).catch((error) => console.warn("Typing state could not be saved:", error));
}








document.addEventListener('DOMContentLoaded', () => {
  if (messageInput) {
    messageInput.addEventListener('input', function () {
      this.style.height = 'auto';
      this.style.height = this.scrollHeight + 'px';
    });
  }
});















if (messageInput) {
  messageInput.addEventListener("input", () => {
    if (window.ncRestoring || document.body.classList.contains("vera-mode")) return;
    const text = messageInput.value.trim();

    if (text.length > 0) {
      setTypingStatus(true);
      clearTimeout(typingTimeout);
      typingTimeout = setTimeout(() => setTypingStatus(false), 2000);
    } else {
      clearTimeout(typingTimeout);
      setTypingStatus(false);
    }
  });
}


/* Enter-to-send (respects the Chat Settings toggle, on by default) */
messageInput?.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    let enterSend = true;
    try {
      const saved = localStorage.getItem("nx:enterSend");
      if (saved !== null) enterSend = JSON.parse(saved);
    } catch {}
    if (enterSend) {
      event.preventDefault();
      sendMsgBtn?.click();
    }
  }
});

async function uploadChatMediaToCloudinary(file, onProgress = null) {
  if (!file.type && mimeFor(file)) file = new File([file], file.name || "file", { type: mimeFor(file), lastModified: file.lastModified });
  file = await prepareImageForUpload(file);          // photos are resized/compressed first: small, fast and under Cloudinary's size limit
  return new Promise((resolve, reject) => {
    if (!file.name) file = new File([file], `status-${Date.now()}.${file.type.startsWith("video/") ? "mp4" : "jpg"}`, { type: file.type || "image/jpeg" });
    const formData = new FormData();
    formData.append("file", file);
    formData.append("upload_preset", "My_NetChat_chat");
    const isAudio = file.type.startsWith("audio/") || (!file.type.startsWith("video/") && file.name.toLowerCase().endsWith(".webm"));
    const isVideo = file.type.startsWith("video/");
    const isImage = file.type.startsWith("image/");
    const endpoint = isAudio || isVideo ? "video" : isImage ? "image" : "raw";
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `https://api.cloudinary.com/v1_1/haludoui/${endpoint}/upload`);
    xhr.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable && typeof onProgress === "function") onProgress(Math.round(event.loaded / event.total * 100));
    });
    xhr.addEventListener("error", () => reject(new Error("Network error during Cloudinary upload")));
    xhr.addEventListener("abort", () => reject(new Error("Upload cancelled")));
    xhr.addEventListener("load", () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText || "{}"); } catch {}
      if (xhr.status < 200 || xhr.status >= 300 || !data.secure_url) {
        reject(new Error(data.error?.message || `Cloudinary upload failed (${xhr.status})`));
        return;
      }
      cacheMedia(data.secure_url, file);
      resolve({
        url: data.secure_url,
        publicId: data.public_id,
        resourceType: isAudio ? "audio" : isVideo ? "video" : isImage ? "image" : "document",
        cloudResourceType: data.resource_type,
        format: data.format || file.name.split(".").pop() || "",
        width: data.width || null,
        height: data.height || null,
        duration: data.duration || null,
        bytes: data.bytes || file.size,
        fileName: file.name,
        mimeType: file.type || "application/octet-stream",
        uploadState: "ready"
      });
    });
    xhr.send(formData);
  });
}

window.netChatUploadMedia = uploadChatMediaToCloudinary;

function validateChatFile(file) {
  const max = file.type.startsWith("image/") ? 10 * 1024 * 1024 : 25 * 1024 * 1024;
  if (!file.size || file.size > max) throw new Error(`${file.name}: ${file.type.startsWith("image/") ? "Images" : "Files"} must be smaller than ${max / 1024 / 1024} MB`);
  const supported = /^(image\/(jpeg|png|webp|gif)|video\/(mp4|webm|quicktime)|audio\/(mpeg|mp4|ogg|webm|wav|x-m4a)|application\/(pdf|msword|vnd\.openxmlformats-officedocument\.|zip|x-zip-compressed)|text\/plain)/.test(file.type || "application/octet-stream");
  const extensionOk = /\.(jpe?g|png|webp|gif|mp4|webm|mov|mp3|m4a|ogg|wav|pdf|docx?|zip|txt)$/i.test(file.name);
  if (!supported && !extensionOk) throw new Error(`${file.name}: this file type is not supported`);
}

const failedDrafts = new Map();
const inFlight = new Set();
function markWaiting(row) {
  if (!row) return;
  row.classList.add("is-pending");
  row.querySelector(".pending-label").textContent = "Waiting for connection";
  const bar = row.querySelector(".send-progress"); if (bar) bar.hidden = true;
}
let flushing = false;
async function flushOutbox() {
  const me = window.netChatAuthUser?.uid;
  if (!me || flushing || !navigator.onLine) return;
  flushing = true;
  try {
    for (const item of await outbox.list()) {
      if (item.uid !== me || inFlight.has(item.id)) continue;
      try {
        const chat = doc(db, "chats", item.conversationId), ref = doc(chat, "messages", item.id);
        const known = await getDocFromCache(ref).catch(() => null);
        if (!known?.exists()) {
          const media = [];
          for (const file of item.files) media.push(await uploadChatMediaToCloudinary(file));
          let info = (await getDoc(chat)).data();
          if (!info && !item.isGroup) {
            info = { participants: [me, item.targetUid], unreadCount: { [me]: 0, [item.targetUid]: 0 }, lastMessage: "", lastMessageSenderId: me, lastMessageAt: serverTimestamp(), lastMessageStatus: "sent", createdAt: serverTimestamp() };
            await setDoc(chat, info);
          }
          if (!info) throw new Error("Chat not available");
          const own = item.ownExpiry, secs = [Number(info.disappearingSeconds) || 0, own?.kind === "timed" ? own.seconds : 0].filter((n) => n > 0);
          await setDoc(ref, { clientId: item.id, senderId: me, text: item.text, media, timestamp: serverTimestamp(), status: "sent", replyTo: item.replyTo, ...item.extra,
            ...(secs.length ? { expiresAt: new Date(Date.now() + Math.min(...secs) * 1000) } : {}),
            ...(own ? { expiryKind: own.kind, ...(own.kind === "viewed" ? { viewTimer: own.seconds } : {}) } : {}) });
          const update = { lastMessage: item.text || "📎 Attachment", lastMessageSenderId: me, lastMessageAt: serverTimestamp(), lastMessageStatus: "sent", lastMessageId: item.id };
          (item.isGroup ? info.participants.filter((u) => u !== me) : [item.targetUid]).forEach((u) => { update[`unreadCount.${u}`] = increment(1); });
          await updateDoc(chat, update).catch(console.warn);
        }
        await outbox.remove(item.id);
        document.querySelector(`.optimistic-message[data-client-message-id="${item.id}"]`)?.remove();
      } catch (error) {
        console.warn("Queued send will retry:", error);
        if (error.code === "permission-denied") { await outbox.remove(item.id); toast("A queued message was rejected by the server."); }
      }
    }
  } finally { flushing = false; }
}
window.addEventListener("online", flushOutbox);
setInterval(flushOutbox, 30000);
window.addEventListener("netchat:conversation-opened", async (event) => {
  for (const item of await outbox.list()) {
    if (item.uid !== window.netChatAuthUser?.uid || item.conversationId !== event.detail.conversationId) continue;
    if (document.querySelector(`[data-client-message-id="${item.id}"]`)) continue;
    markWaiting(renderOptimisticMessage(item.id, item.text, item.files, item.extra));
  }
});
// Cache first; the server copy refreshes the cache in the background.
async function fastDoc(ref) {
  try { const snap = await getDocFromCache(ref); getDoc(ref).catch(() => {}); return snap; } catch (_) { return getDoc(ref); }
}
// Reconnect at once instead of waiting out Firestore's retry delay.
window.addEventListener("online", async () => {
  try { await disableNetwork(db); await enableNetwork(db); } catch (e) { console.warn("Reconnect failed:", e); }
  if (window.netChatAuthUser) renderMyCard().catch(() => {});
});
function renderOptimisticMessage(clientId, text, files, extra = {}) {
  const body = document.getElementById("chatMessagesBody");
  if (!body) return null;
  body.querySelector(".chat-empty-state")?.remove();
  const row = document.createElement("div");
  row.className = "msg-row outgoing optimistic-message";
  row.dataset.clientMessageId = clientId;
  const visual = files.filter((file) => kindOfFile(file) !== "other");
  const shown = visual.slice(0, 4), hiddenCount = visual.length - shown.length;
  const gridTiles = shown.map((file, i) => `<div class="nx-pg-tile" data-fi="${i}"><span class="nx-pg-skel"></span><img alt="" hidden>${kindOfFile(file) === "video" ? `<span class="material-symbols-outlined nx-pg-play">play_arrow</span>` : ""}<div class="nx-pg-state" aria-hidden="true"><span class="nx-pg-pct">Waiting</span></div>${i === 3 && hiddenCount > 0 ? `<span class="nx-pg-more">+${hiddenCount}</span>` : ""}</div>`).join("");
  const previews = (visual.length ? `<div class="nx-pending-grid n${Math.min(visual.length, 4)}">${gridTiles}</div>` : "") + files.filter((file) => !visual.includes(file)).map((file) => {
    if (file.type.startsWith("audio/") || file.name.endsWith(".webm")) return `<div class="nx-voice-note pending"><audio></audio><span class="nx-voice-face"><span class="material-symbols-outlined">person</span></span><button type="button" class="nx-voice-play" disabled aria-label="Sending voice message"><span class="material-symbols-outlined">play_arrow</span></button><div class="nx-voice-track"><div class="nx-voice-line"><div class="nx-voice-wave">${[30,62,44,86,68,34,58,94,78,46,72,88,52,28,64,82,48,38,76,60,42,68,36,24].map((h) => `<i style="--h:${h}%"></i>`).join("")}</div></div><small>Sending…</small></div><button type="button" class="nx-voice-speed" disabled>1×</button></div>`;
    return `<span class="material-symbols-outlined">description</span><span>${escapeHTML(file.name)}</span>`;
  }).join("");
  row.innerHTML = `<div class="msg-bubble">${previews}${text ? `<p class="msg-text">${escapeHTML(text)}</p>` : ""}${extra.poll ? `<p class="msg-text">${escapeHTML(extra.poll.question)}</p>` : ""}${extra.location ? `<p class="nl-pending">📍 ${extra.location.live ? "Live location" : "Location"}</p>` : ""}<div class="msg-meta"><span class="pending-label">Sending…</span><span class="material-symbols-outlined msg-status">schedule</span></div><div class="send-failure" hidden><p></p><button type="button">Retry</button></div><div class="send-progress" hidden><i></i><small></small></div></div>`;
  body.appendChild(row);
  row._visualFiles = shown;
  shown.forEach((file, i) => {
    const tile = row.querySelector(`.nx-pg-tile[data-fi="${i}"]`);
    thumbFor(file).then((u) => { const img = tile?.querySelector("img"); if (!img) return; img.onerror = () => { img.remove(); tile.classList.add("ready"); }; img.src = u || URL.createObjectURL(file); img.hidden = false; tile.classList.add("ready"); });
  });
  body.scrollTo({ top: body.scrollHeight, behavior: "smooth" });
  return row;
}
/* per-tile upload state: waiting → uploading (percent) → done, or failed */
function setTileState(row, file, state, pct = 0) {
  const i = row?._visualFiles?.indexOf(file); if (i == null || i < 0) return;
  const tile = row.querySelector(`.nx-pg-tile[data-fi="${i}"]`); if (!tile) return;
  tile.classList.remove("is-uploading", "is-done", "is-failed"); tile.classList.add(`is-${state}`);
  const t = tile.querySelector(".nx-pg-pct"); if (t) t.textContent = state === "uploading" ? `${pct}%` : state === "done" ? "✓" : state === "failed" ? "Failed" : "Waiting";
}

async function sendMessagePayload(payload = {}) {
  const messageText = String(payload.text ?? messageInput.value).trim();
  const filesToUpload = [...(payload.files || selectedChatMedia)];
  { const check = validateMediaSelection([], filesToUpload); if (check.skipped > 0) { toast(check.message || "Too many files selected."); return false; } }
  const extra = payload.extra || {};
  const user = window.netChatAuthUser;
  // Channels reuse this exact composer: while a channel is open, the send is handed to the channel module (posts, not chat messages).
  const channelHook = window.netChatSendHook;
  if (channelHook && channelHook.active()) {
    if (!messageText && !filesToUpload.length && !extra.poll && !extra.location) return false;
    try { filesToUpload.forEach(validateChatFile); } catch (error) { toast(error.message || "This file cannot be sent"); return false; }
    sendMsgBtn.disabled = true; sendMsgBtn.setAttribute("aria-busy", "true");
    let posted = false;
    try { posted = await channelHook.send({ text: messageText, files: filesToUpload, extra, upload: uploadChatMediaToCloudinary }); }
    finally { sendMsgBtn.disabled = false; sendMsgBtn.removeAttribute("aria-busy"); }
    if (posted) {
      messageInput.value = ""; messageInput.dispatchEvent(new Event("input", { bubbles: true })); messageInput.style.height = "auto";
      selectedChatMedia = []; if (chatMediaPreview) chatMediaPreview.hidden = true; if (chatMediaPreviewList) chatMediaPreviewList.innerHTML = "";
    }
    return posted;
  }
  if (!user || !activeTargetUser || !activeConversationId) { toast("Open a conversation before sending"); return false; }
  if (!messageText && !filesToUpload.length && !extra.poll && !extra.location) return false;
  if (!activeTargetUser.isGroup) {
    const peerUid = activeTargetUser.theNewCreatedUser || activeTargetUser.uid;
    if (!peerUid) { toast("This contact is unavailable"); return false; }
    const ownBlock = await getDocFromCache(doc(window.netChatDB, "user", user.uid, "blockedUsers", peerUid)).catch(() => navigator.onLine ? getDoc(doc(window.netChatDB, "user", user.uid, "blockedUsers", peerUid)).catch(() => null) : null);
    if (ownBlock?.exists()) { toast("You blocked this contact. Unblock them before sending messages."); return false; }
  }
  if (activeTargetUser.isGroup) {
    const chat = activeChatData || activeTargetUser;
    if (!(chat.participants || []).includes(user.uid)) { toast("You are no longer a member of this group"); return false; }
    if (chat.groupDeleted) { toast("This group was deleted"); return false; }
    if (chat.onlyAdminsCanMessage === true && chat.createdBy !== user.uid && !(chat.admins || []).includes(user.uid)) { toast("Only admins can send messages in this group"); return false; }
  }
  try { filesToUpload.forEach(validateChatFile); }
  catch (error) { toast(error.message || "This file cannot be sent"); return false; }
  const clientId = crypto.randomUUID();
  const replyData = replyingToMessage?.full ? replyingToMessage.full : replyingToMessage ? { messageId: replyingToMessage.id, text: String(replyingToMessage.text || "").slice(0, 200), senderId: replyingToMessage.senderId, senderName: replyingToMessage.senderName } : null;
  const optimistic = renderOptimisticMessage(clientId, messageText, filesToUpload, extra);
  const progress = optimistic?.querySelector(".send-progress");
  if (progress && filesToUpload.length) progress.hidden = false;
  sendMsgBtn.disabled = true;
  sendMsgBtn.setAttribute("aria-busy", "true");
  replyingToMessage = null;
  paintReplyPreview();
  messageInput.value = "";
  messageInput.dispatchEvent(new Event("input", { bubbles: true }));
  messageInput.style.height = "auto";
  selectedChatMedia = [];
  if (chatMediaPreview) chatMediaPreview.hidden = true;
  if (chatMediaPreviewList) chatMediaPreviewList.innerHTML = "";
  setTypingStatus(false);
  clearTimeout(typingTimeout);

  try {
    const targetUid = activeTargetUser.theNewCreatedUser || activeTargetUser.uid;
    const isGroup = activeTargetUser.isGroup === true || activeTargetUser.type === "group";
    const conversationId = isGroup ? activeConversationId : createConversationId(user.uid, targetUid);
    if (conversationId !== activeConversationId) throw new Error("The active conversation changed. Please retry.");
    const conversationRef = doc(window.netChatDB, "chats", conversationId);
    const ownExpiry = window.netChatTakeExpiry?.() || null;
    if (filesToUpload.length || !(await getDocFromCache(conversationRef).catch(() => null))?.exists()) { // saved first, so closing the app cannot lose it
      inFlight.add(clientId);
      await outbox.put({ id: clientId, uid: user.uid, conversationId, targetUid, isGroup, text: messageText, files: filesToUpload, extra, replyTo: replyData, ownExpiry });
      if (!navigator.onLine) { inFlight.delete(clientId); markWaiting(optimistic); return true; }
    }
    let conversationSnapshot = await getDocFromCache(conversationRef).catch(() => getDoc(conversationRef));
    const total = filesToUpload.length, uploadedMedia = new Array(total), pcts = new Array(total).fill(0);
    let finished = 0;
    const paint = () => {
      if (!progress || !total) return;
      const overall = Math.round(pcts.reduce((a, b) => a + b, 0) / total);
      progress.querySelector("i").style.width = `${overall}%`;
      progress.querySelector("small").textContent = `Uploading ${Math.min(finished + 1, total)}/${total} · ${overall}%`;
    };
    // Three files at a time; files already uploaded on an earlier attempt are reused, so "Retry" only re-sends what failed.
    await runPool(filesToUpload, async (file, index) => {
      const cached = uploadCache.get(file);
      if (cached) { uploadedMedia[index] = cached; pcts[index] = 100; finished++; setTileState(optimistic, file, "done"); paint(); return; }
      setTileState(optimistic, file, "uploading", 0);
      let uploaded;
      for (let attempt = 1; ; attempt++) {   // one automatic retry per file for a flaky connection
        try { uploaded = await uploadChatMediaToCloudinary(file, (percent) => { pcts[index] = percent; setTileState(optimistic, file, "uploading", percent); paint(); }); break; }
        catch (uploadError) {
          if (attempt >= 2 || navigator.onLine === false) { setTileState(optimistic, file, "failed"); throw uploadError; }
          pcts[index] = 0; await new Promise((r) => setTimeout(r, 1200));
        }
      }
      uploadCache.set(file, uploaded); uploadedMedia[index] = uploaded; pcts[index] = 100; finished++;
      setTileState(optimistic, file, "done"); paint();
    }, 3);
    if (!conversationSnapshot.exists()) {
      if (isGroup) throw new Error("This group no longer exists");
      await setDoc(conversationRef, {
        unreadCount: { [targetUid]: 0, [user.uid]: 0 },
        participants: [user.uid, targetUid],
        lastMessage: "",
        lastMessageSenderId: user.uid,
        lastMessageAt: serverTimestamp(),
        lastMessageStatus: "sent",
        createdAt: serverTimestamp(),
        ...window.netChatNewChatTimer()
      });
      conversationSnapshot = await getDoc(conversationRef);
    }
    // Conversation-wide disappearing messages (unchanged) and the NEW per-message expiration coexist:
    // when both apply, the EARLIER expiry wins. "After viewed" messages get their expiresAt when the recipient opens them.
    const convSeconds = conversationSnapshot.exists() ? Number(conversationSnapshot.data().disappearingSeconds) : 0;
    const earliestExpiryMs = [convSeconds > 0 ? (window.NCMsg?.serverNow?.() ?? Date.now()) + convSeconds * 1000 : 0, ownExpiry?.kind === "timed" ? (window.NCMsg?.serverNow?.() ?? Date.now()) + ownExpiry.seconds * 1000 : 0].filter(Boolean).sort((a, b) => a - b)[0] || 0;
    const messageRef = doc(collection(conversationRef, "messages"), clientId); // stable ID: no duplicates
    const delivery = setDoc(messageRef, {
      clientId,
      senderId: user.uid,
      text: messageText,
      media: uploadedMedia,
      timestamp: serverTimestamp(),
      status: "sent",
      replyTo: replyData,
      ...extra,
      ...(earliestExpiryMs ? { expiresAt: new Date(earliestExpiryMs) } : {}),
      ...(ownExpiry ? { expiryKind: ownExpiry.kind, ...(ownExpiry.kind === "viewed" ? { viewTimer: ownExpiry.seconds } : {}) } : {})
    });
    let preview = messageText || (extra.poll ? `📊 ${extra.poll.question}` : extra.location ? (extra.location.live ? "📍 Live location" : "📍 Location") : "");
    if (!preview && uploadedMedia.length) {
      const kind = uploadedMedia[0].resourceType;
      preview = kind === "video" ? "🎥 Video" : kind === "audio" ? "🎙 Voice note" : kind === "document" ? `📄 ${uploadedMedia[0].fileName}` : uploadedMedia.length > 1 ? `📷 ${uploadedMedia.length} photos` : "📷 Photo";
    }
    const chatUpdate = { lastMessage: preview, lastMessageSenderId: user.uid, lastMessageAt: serverTimestamp(), lastMessageStatus: "sent", lastMessageId: messageRef.id };
    if (isGroup) (activeTargetUser.participants || activeChatData?.participants || []).filter((uid) => uid !== user.uid).forEach((uid) => { chatUpdate[`unreadCount.${uid}`] = increment(1); });
    else chatUpdate[`unreadCount.${targetUid}`] = increment(1);
    // Not awaited: Firestore stores both writes on the device and uploads them on reconnect.
    delivery.catch((error) => { console.error("Message rejected:", error); toast("A message was rejected by the server."); });
    updateDoc(conversationRef, chatUpdate).catch((error) => console.warn("Chat-list preview update failed:", error));
    window.netChatTrackAchievementEvent?.("message");
    window.netChatPlaySound?.("sent");
    failedDrafts.delete(clientId);
    inFlight.delete(clientId); outbox.remove(clientId).catch(() => {});
    setTimeout(() => { releaseThumbs(filesToUpload); filesToUpload.forEach((f) => uploadCache.delete(f)); }, 4000);
    return true;
  } catch (error) {
    console.error("Message send failed:", error);
    inFlight.delete(clientId);
    if (!navigator.onLine || (filesToUpload.length && /network/i.test(error.message))) { markWaiting(optimistic); return true; }
    outbox.remove(clientId).catch(() => {});
    failedDrafts.set(clientId, { text: messageText, files: filesToUpload, extra, conversationId: activeConversationId });
    if (optimistic) {
      const failure = optimistic.querySelector(".send-failure");
      if (!navigator.onLine) {
        optimistic.classList.add("is-pending");
        optimistic.classList.remove("send-failed");
        optimistic.querySelector(".pending-label").textContent = "Waiting for connection";
        if (failure) failure.hidden = true;
        optimistic.dataset.pendingOffline = "true";
      } else {
        optimistic.classList.add("send-failed");
        if (failure) {
          failure.hidden = false;
          failure.querySelector("p").textContent = error.message || "Message not sent";
        }
        optimistic.querySelector(".pending-label").textContent = "Not sent";
      }
      if (progress) progress.hidden = true;
    }
    toast(error.message || "Message not sent. Use Retry on the message.");
    return false;
  } finally {
    sendMsgBtn.disabled = false;
    sendMsgBtn.removeAttribute("aria-busy");
  }
}
window.netChatSendMessage = sendMessagePayload;
window.netChatGetActiveChat = () => ({ id: activeConversationId, isGroup: !!(activeTargetUser && (activeTargetUser.isGroup === true || activeTargetUser.type === "group")), participants: (activeChatData || activeTargetUser || {}).participants || [], channelActive: !!(window.netChatSendHook && window.netChatSendHook.active()) });

document.getElementById("chatMessagesBody")?.addEventListener("click", async (event) => {
  const retry = event.target.closest(".send-failure button");
  if (!retry) return;
  const row = retry.closest("[data-client-message-id]");
  const draft = failedDrafts.get(row?.dataset.clientMessageId);
  if (!draft) return;
  row.remove();
  failedDrafts.delete(row.dataset.clientMessageId);
  await sendMessagePayload(draft);
});

window.addEventListener("online", async () => {
  const body = document.getElementById("chatMessagesBody");
  if (!body || !activeConversationId) return;
  const pendingRows = [...body.querySelectorAll('[data-pending-offline="true"]')];
  for (const row of pendingRows) {
    const clientId = row.dataset.clientMessageId;
    const draft = failedDrafts.get(clientId);
    if (!draft || draft.conversationId !== activeConversationId) continue;
    row.remove();
    failedDrafts.delete(clientId);
    await sendMessagePayload(draft);
  }
});

if (sendMsgBtn) sendMsgBtn.addEventListener("click", () => sendMessagePayload());

// ==========================================
// CALLS — the calling engine now lives in netchat-calls.js (window.NetChatCalls).
// These thin wrappers keep the existing buttons/entry points (header, profile card, call list) working,
// and gather the chat context (direct peer or group members) that only this file can see.
// ==========================================
async function startVideoCall(withVideo = true) {
  if (!activeConversationId || !activeTargetUser) return;
  const calls = window.NetChatCalls;
  if (!calls) { toast("Calling is still loading. Try again in a moment."); return; }
  const type = withVideo ? "video" : "voice";
  if (activeTargetUser.isGroup) {
    const chat = activeChatData || activeTargetUser;
    if (!(chat.participants || []).includes(window.netChatAuthUser.uid)) { toast("You are no longer a member of this group"); return; }
    await calls.startGroup({ conversationId: activeConversationId, members: chat.participants || [], type, title: chat.groupName || activeTargetUser.groupName || "Group call" });
    return;
  }
  const targetUserId = activeTargetUser.theNewCreatedUser || activeTargetUser.uid;
  await calls.startDirect({ conversationId: activeConversationId, peerUid: targetUserId, type });
}
function listenForIncomingCalls() { window.NetChatCalls?.listen?.(); }
function endCall() { window.NetChatCalls?.leave?.(); }

document.addEventListener("DOMContentLoaded", () => {
  const startCallBtn = document.getElementById("startCallBtn");
  if (startCallBtn) startCallBtn.addEventListener("click", () => startVideoCall());

  const btnVideoCall = document.getElementById("btnVideoCall");
  if (btnVideoCall) {
    btnVideoCall.addEventListener("click", () => {
      document.getElementById("userProfileModal")?.classList.remove("active");
      document.getElementById("profileBackdrop")?.classList.remove("active");
      closeSearch();
      if (activeTargetUser && !activeConversationId) {
        activeConversationId = createConversationId(window.netChatAuthUser.uid, activeTargetUser.theNewCreatedUser || activeTargetUser.uid);
      }
      startVideoCall();
    });
  }
});

/* Chat dropdown interactions are owned by chat-menu.js to avoid duplicate toggles. */

const filterButtons = document.querySelectorAll(".fitter-side .top-item");
let activeChatFilter = "all";
let chatSearchTerm = "";

function applyChatListFilters() {
  window.dispatchEvent(new Event("netchat:chatlist-filtering"));
  const cards = [...document.querySelectorAll("#chatList .chat-card")];
  let visibleCount = 0;

  cards.forEach((card) => {
    const name = (card.querySelector("h3")?.textContent || "").toLowerCase();
    const matchesSearch = name.includes(chatSearchTerm);
    const matchesFilter = activeChatFilter === "all" ||
      (activeChatFilter === "unread" && !!card.querySelector(".badge")) ||
      (activeChatFilter === "favourites" && card.dataset.isFavorite === "true") ||
      (activeChatFilter === "groups" && card.dataset.isGroup === "true") ||
      (activeChatFilter === "personal" && card.dataset.isGroup !== "true") ||
      (!["all", "unread", "favourites", "groups", "personal"].includes(activeChatFilter) && !!window.netChatFolderHas?.(activeChatFilter, card.dataset.conversationId));
    const visible = matchesSearch && matchesFilter;
    card.style.display = visible ? "" : "none";
    if (visible) visibleCount++;
  });

  let emptyState = document.getElementById("chatFilterEmpty");
  if (!emptyState && chatList) {
    emptyState = document.createElement("p");
    emptyState.id = "chatFilterEmpty";
    emptyState.className = "chat-filter-empty";
    emptyState.style.cssText = "padding:20px 8px;text-align:center;color:var(--wa-text-muted);font-size:13px;";
    chatList.appendChild(emptyState);
  }

  if (emptyState) {
    const hasChatCards = cards.length > 0;
    emptyState.hidden = !hasChatCards || visibleCount > 0;
    emptyState.textContent = activeChatFilter === "personal" ? "No personal chats yet."
      : !["all", "unread", "favourites", "groups"].includes(activeChatFilter) ? "No chats in this folder yet. Use “Add chats” above to organise them."
      : activeChatFilter === "unread"
      ? "No unread chats."
      : activeChatFilter === "favourites"
        ? "No favourite chats yet. Tap the star on a chat to save it here."
        : activeChatFilter === "groups"
          ? "No group chats yet. Create one from the quick menu."
          : (chatSearchTerm ? "No chats match your search." : "No chats yet.");
  }
}

/* Folder tabs (netchat-features.js) drive the same filter state. */
window.netChatSetChatFilter = (key) => { activeChatFilter = key; applyChatListFilters(); };
window.netChatApplyChatFilters = () => applyChatListFilters();
filterButtons.forEach((button) => {
  button.addEventListener("click", () => {
    const requested = button.textContent.trim().toLowerCase();
    if (["all", "unread", "favourites", "groups"].includes(requested)) {
      activeChatFilter = requested;
      filterButtons.forEach((btn) => btn.classList.toggle("active", btn === button));
      applyChatListFilters();
      return;
    }
  });
});

const bottomNavItems = document.querySelectorAll(".bottom-nav .nav-item");

bottomNavItems.forEach((item) => {
  item.addEventListener("click", (event) => {
    event.preventDefault();

    bottomNavItems.forEach((btn) => btn.classList.remove("active"));
    item.classList.add("active");
  });
});

const updatesNavBtn = document.getElementById("updatesNavBtn");
const updatesScreen = document.getElementById("updatesScreen");

if (updatesNavBtn && updatesScreen) {
  updatesNavBtn.addEventListener("click", (event) => {
    event.preventDefault();
    chatList.style.display = "none";
    updatesScreen.style.display = "block";
    refreshStatusFeed();
  });
}

document.getElementById("stBackBtn")?.addEventListener("click", () => document.getElementById("chatsNavBtn")?.click());
document.getElementById("stRefreshBtn")?.addEventListener("click", async (event) => {
  const b = event.currentTarget; b.classList.add("spin");
  try { await window.netChatRefreshStatus?.(); } finally { setTimeout(() => b.classList.remove("spin"), 500); }
});

const chatsNavBtn = document.getElementById("chatsNavBtn");

if (chatsNavBtn && updatesScreen) {
  chatsNavBtn.addEventListener("click", (event) => {
    event.preventDefault();
    updatesScreen.style.display = "none";
    chatList.style.display = "";
  });
}

["communities", "calls"].forEach((feature) => {
  const button = document.getElementById(`${feature}NavBtn`);
  button?.addEventListener("click", (event) => {
    event.preventDefault();
    if (updatesScreen) updatesScreen.style.display = "none";
    if (chatList) chatList.style.display = "";
    window.netChatOpenFeature?.(feature);
  });
});

/* ============================================================
   NETCHAT — STATUS MODULE — real Firestore backend
   Contacts → statuses → privacy → viewers. No demo data.
   ============================================================ */
'use strict';

const $  = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const DAY = 24 * 60 * 60 * 1000;
const now = () => Date.now();

const isLive = status => {
  if (!status?.expiresAt) return false;
  const expiresAt = status.expiresAt.toMillis
    ? status.expiresAt.toMillis()
    : new Date(status.expiresAt).getTime();
  return expiresAt > Date.now();
};

const statusTime = ts => {
  if (!ts) return Date.now();
  return ts.toMillis ? ts.toMillis() : new Date(ts).getTime();
};

const timeAgo = ts => {
  const m = Math.floor((now() - statusTime(ts)) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return m + 'm ago';
  return Math.floor(m / 60) + 'h ago';
};

const expiresIn = ts => {
  if (!ts) return '';
  const ms = statusTime(ts) - now();
  const h = Math.max(0, Math.ceil(ms / 3600000));
  return h <= 1 ? 'less than 1h left' : 'expires in ' + h + 'h';
};

/* ---------- toast ---------- */
let toastT;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastT);
  toastT = setTimeout(() => t.classList.remove('show'), 2400);
}

/* ---------- avatar helper (SVG data-URI) ---------- */
function avatarURI(name, color) {
  const initials = String(name || '?').split(' ').map(w => w[0]).slice(0, 2).join('').toUpperCase();
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='96' height='96'>
    <defs><linearGradient id='g' x1='0' y1='0' x2='1' y2='1'>
      <stop offset='0' stop-color='${color}' stop-opacity='.45'/><stop offset='1' stop-color='%230b0f17'/>
    </linearGradient></defs>
    <rect width='96' height='96' fill='url(%23g)'/>
    <text x='48' y='58' font-family='Arial' font-size='30' font-weight='bold' fill='${color}' text-anchor='middle'>${initials}</text></svg>`;
  return 'data:image/svg+xml,' + encodeURIComponent(svg).replace(/%2523/g, '%23');
}

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));

/* text status backgrounds */
const TEXT_BGS = [
  'linear-gradient(135deg,#0ea5e9,#6366f1)',
  'linear-gradient(135deg,#9d4edd,#4c1d95)',
  'linear-gradient(135deg,#00f0ff,#0e7490)',
  'linear-gradient(135deg,#f472b6,#be123c)',
  'linear-gradient(135deg,#34d399,#065f46)',
  'linear-gradient(135deg,#fbbf24,#b45309)',
];

const PRIVACY_LABELS = {
  contacts: 'My contacts',
  except: 'My contacts except…',
  only: 'Only share with…'
};

/* ============================================================
   MY STATUSES
   ============================================================ */
async function loadMyStatuses() {
  const user = window.netChatAuthUser;
  if (!user) {
    console.log("STATUS: no authenticated user");
    return [];
  }

  try {
    const statusesRef = collection(db, "user", user.uid, "statuses");
    const snapshot = await getDocs(statusesRef);

    // Silently delete expired docs so storage doesn't fill up
    snapshot.docs.forEach(d => {
      if (!isLive(d.data())) deleteDoc(d.ref).catch(() => {});
    });

    const statuses = snapshot.docs.map(statusDoc => ({
      id: statusDoc.id,
      ...statusDoc.data()
    }));

    console.log("STATUS: my Firestore statuses loaded:", statuses);
    return statuses;
  } catch (error) {
    console.error("STATUS: failed to load my statuses:", error);
    return [];
  }
}

/* ============================================================
   STATUS PRIVACY (stored on the owner's user doc)
   ============================================================ */
const STATUS_PRIVACY_DEFAULT = { mode: "contacts", excluded: [], included: [] };

async function getStatusPrivacy(ownerUid) {
  try {
    const snap = await getDoc(doc(db, "user", ownerUid));
    if (!snap.exists()) return STATUS_PRIVACY_DEFAULT;
    return { ...STATUS_PRIVACY_DEFAULT, ...(snap.data().statusPrivacy || {}) };
  } catch (e) {
    return STATUS_PRIVACY_DEFAULT;
  }
}

function isStatusVisibleTo(privacy, viewerUid) {
  if (privacy.mode === "except") return !(privacy.excluded || []).includes(viewerUid);
  if (privacy.mode === "only")   return (privacy.included || []).includes(viewerUid);
  return true; // "contacts"
}

/* ============================================================
   REAL CONTACT STATUS FEED
   Source of truth: user/{myUid}/contacts — never the chats list.
   ============================================================ */
let realStatusContacts = [];

async function loadContactStatuses() {
  const user = window.netChatAuthUser;
  if (!user) {
    console.log("STATUS: no authenticated user yet");
    return [];
  }

  try {
    const contactsRef = collection(db, "user", user.uid, "contacts");
    const contactsSnapshot = await getDocs(contactsRef);

    console.log("STATUS: contacts path:", `user/${user.uid}/contacts`);
    console.log("STATUS: raw contact docs:",
      contactsSnapshot.docs.map(d => ({ uid: d.id, ...d.data() })));

    const myUid = user.uid;
    const results = [];

    for (const contactDoc of contactsSnapshot.docs) {
      const contactUid = contactDoc.id;
      const rel = contactDoc.data();

      if (rel.status !== "accepted") {
        console.log(`STATUS: skip ${contactUid} — relationship status is "${rel.status}"`);
        continue;
      }

      if (await blockedEitherWay(contactUid)) continue;

      const [userSnap, privacy] = await Promise.all([
        getDoc(doc(db, "user", contactUid)),
        getStatusPrivacy(contactUid)
      ]);

      if (!userSnap.exists()) {
        console.log(`STATUS: skip ${contactUid} — user profile doc missing`);
        continue;
      }

      if (!isStatusVisibleTo(privacy, myUid)) {
        console.log(`STATUS: skip ${contactUid} — their privacy (${privacy.mode}) hides it from you`);
        continue;
      }

      const userData = userSnap.data();
      const statusesSnap = await getDocs(collection(db, "user", contactUid, "statuses"));

      const all = statusesSnap.docs.map(s => ({ id: s.id, ...s.data() }));
      const live = all.filter(isLive).sort(
        (a, b) => statusTime(a.createdAt) - statusTime(b.createdAt)
      );

      console.log(`STATUS: ${userData.userFullname || contactUid} — ${all.length} total, ${live.length} live`);

      if (!live.length) continue; // WhatsApp rule: no live status → not shown

      results.push({
        id: contactUid,
        name: userData.userFullname || "NetChat User",
        color: "#00f0ff",
        profileImage: userData.profileImage || "",
        statuses: live
      });
    }

    console.log("STATUS: real contact statuses loaded:", results);
    return results;
  } catch (error) {
    console.error("STATUS: failed to load contact statuses:", error);
    return [];
  }
}

// Apply a block (or its removal) to the status list and an open viewer straight away.
window.addEventListener("netchat:peer-changed", (event) => {
  const { uid, key, was } = event.detail;
  if (key !== "iBlocked" && key !== "theyBlocked") return;
  if (peerBlocked(uid)) {
    realStatusContacts = realStatusContacts.filter((c) => c.id !== uid);
    renderLists();
    if (viewer.open && viewer.list[viewer.idx]?.author?.id === uid) closeViewer();
  } else if (was === true) refreshStatusFeed();
});

/* Have I already viewed this specific status? (real viewer doc) */
async function hasViewedStatus(ownerUid, statusId) {
  const me = window.netChatAuthUser;
  if (!me) return false;
  try {
    const snap = await getDoc(
      doc(db, "user", ownerUid, "statuses", statusId, "viewers", me.uid)
    );
    return snap.exists();
  } catch {
    return false;
  }
}

async function refreshStatusFeed() {
  realStatusContacts = await loadContactStatuses();
  renderLists();
}

/* ============================================================
   RENDER — my card + contact lists
   ============================================================ */
async function renderMyCard() {
  const cachedImage = window.netChatUserData?.profileImage;
  const early = $('#myAvatarImg');
  if (cachedImage && early) { early.src = cachedImage; early.style.display = 'block'; }
  const statuses = await loadMyStatuses().catch(() => []);
  const live = statuses.filter(isLive);

  const av = $('#myStatusAvatar');

  const profileImage = window.netChatUserData?.profileImage;
  if (profileImage) {
    const img = $('#myAvatarImg');
    if (img) {
      img.src = profileImage;
      img.style.display = 'block';
    }
  }

  av.classList.toggle('has-ring', live.length > 0);
  const ringBox = $('#myStatusRing'); if (ringBox) ringBox.innerHTML = live.length ? segmentedRing(live.length, [], { size: 64, stroke: 3 }) : '';

  $('#myStatusTitle').textContent = 'My status';
  $('#myStatusSub').innerHTML = live.length
    ? `<b>${live.length}</b> update${live.length > 1 ? 's' : ''}`
    : 'Tap to add a status update';
  $('#myStatusChevron').textContent = live.length ? 'visibility' : 'chevron_right';

  const myPrivacyMode = window.netChatUserData?.statusPrivacy?.mode || 'contacts';
  $('#privacyLabel').textContent = PRIVACY_LABELS[myPrivacyMode];
}

async function renderLists() {
  const recentList = $('#recentList');
  const viewedList = $('#viewedList');

  if (!realStatusContacts.length) {
    recentList.innerHTML = `<div class="status-empty">No recent updates</div>`;
    const rc0 = $('#recentCount'); if (rc0) rc0.textContent = '';
    viewedList.innerHTML = "";
    $('#viewedSection').style.display = 'none';
    return;
  }

  const recent = [];
  const viewed = [];

  for (const c of realStatusContacts) {
    const flags = await Promise.all(
      c.statuses.map(s => hasViewedStatus(c.id, s.id))
    );
    c._viewed = flags;
    (flags.every(Boolean) ? viewed : recent).push(c);
  }

  recentList.innerHTML = recent.length
    ? recent.map(contactCardHTML).join('')
    : `<div class="status-empty">No recent updates</div>`;

  viewedList.innerHTML = viewed.length
    ? viewed.map(contactCardHTML).join('')
    : `<div class="status-empty">Statuses you open will appear here</div>`;

  $('#viewedSection').style.display = viewed.length ? '' : 'none';
  const rc = $('#recentCount'); if (rc) rc.textContent = recent.length ? `${recent.length} ${recent.length === 1 ? 'contact' : 'contacts'}` : '';

  $$('#recentList .status-contact-card, #viewedList .status-contact-card').forEach(el => {
    el.onclick = () => {
      const c = realStatusContacts.find(x => x.id === el.dataset.id);
      if (!c) return;
      const first = (c._viewed || []).findIndex(v => !v);   // like WhatsApp: start at the first update you have not seen
      openViewer(c, first > 0 ? first : 0);
    };
  });
}

function contactCardHTML(c) {
  const live = c.statuses.filter(isLive);
  const latest = live[live.length - 1] || live[0];
  const avatar = c.profileImage || avatarURI(c.name, c.color);
  const seen = c._viewed || [];
  const unseen = live.filter((_, i) => !seen[i]).length;
  return `<button class="status-contact-card${unseen ? '' : ' all-seen'}" data-id="${c.id}">
    <div class="sc-avatar"><span class="st-ring-wrap">${segmentedRing(live.length, seen, { size: 60, stroke: 3 })}</span><div><img src="${avatar}" alt=""></div></div>
    <div class="sc-meta"><b>${esc(c.name)}</b><small>${timeAgo(latest.createdAt)}${live.length > 1 ? ` · ${live.length} updates` : ''}</small></div>
    ${previewTile(latest, TEXT_BGS)}
  </button>`;
}

/* ============================================================
   CREATE SHEET → COMPOSER
   ============================================================ */
let composerMode = 'text', composerBg = 0, mediaData = null, mediaMime = '';

function openSheet(sheet, bk) { sheet.classList.add('open'); bk.classList.add('show'); }
function closeSheet(sheet, bk) { sheet.classList.remove('open'); bk.classList.remove('show'); }

$('#addStatusBtn').addEventListener('click', e => {
  e.stopPropagation();
  openSheet($('#createSheet'), $('#createSheetBk'));
});
$('#st2AddBtn')?.addEventListener('click', () => openSheet($('#createSheet'), $('#createSheetBk')));
$$('#myStatusQuick [data-quick]').forEach(b => b.addEventListener('click', (e) => {
  e.stopPropagation();                                   // the card itself opens the viewer
  if (b.dataset.quick === 'voice') window.netChatOpenVoiceStatus?.(); else openComposer(b.dataset.quick);
}));
$('#createSheetBk').onclick = () => closeSheet($('#createSheet'), $('#createSheetBk'));
$('#createSheetCancel').onclick = () => closeSheet($('#createSheet'), $('#createSheetBk'));

$('#myStatusChevron')?.addEventListener('click', async (event) => {
  event.stopPropagation();
  const statuses = (await loadMyStatuses()).filter(isLive).sort((a,b) => statusTime(b.createdAt)-statusTime(a.createdAt));
  if (!statuses.length) { openSheet($('#createSheet'), $('#createSheetBk')); return; }
  showViewersSheet(statuses[0].id, { pause: false });
});

$('#myStatusCard').addEventListener('click', async () => {
  const statuses = await loadMyStatuses();
  const liveStatuses = statuses.filter(isLive);

  if (liveStatuses.length > 0) {
    openViewer(null);
  } else {
    openSheet($('#createSheet'), $('#createSheetBk'));
  }
});

/* Status composer: text + multi-media batch */
const statusMediaItems = [];
let activeStatusMediaIndex = 0;

$('#bgChips').innerHTML = TEXT_BGS.map((b, i) =>
  `<div class="bg-chip${i === 0 ? ' on' : ''}" data-i="${i}" style="background:${b}"></div>`).join('');
$$('#bgChips .bg-chip').forEach(ch => ch.onclick = () => {
  composerBg = +ch.dataset.i;
  $$('#bgChips .bg-chip').forEach(x => x.classList.toggle('on', x === ch));
  $('#textStage').style.background = TEXT_BGS[composerBg];
  $('#charCount').style.color = '#fff';
});
$('#textStage').style.background = TEXT_BGS[0];
$('#charCount').style.color = '#fff';
$('#statusText').addEventListener('input', e => $('#charCount').textContent = e.target.value.length + '/700');

$$('.create-opt').forEach(btn => btn.onclick = () => {
  closeSheet($('#createSheet'), $('#createSheetBk'));
  if (btn.dataset.mode === 'voice') { window.netChatOpenVoiceStatus?.(); return; }   // Voice Status (netchat-voice-status.js)
  openComposer(btn.dataset.mode);
});
window.netChatRefreshStatus = async () => { try { await renderMyCard(); await refreshStatusFeed(); } catch (e) { console.warn('STATUS refresh failed', e); } };

function openComposer(mode) {
  composerMode = mode;
  $('#composerTitle').textContent = mode === 'text' ? 'New text status' : 'New media status';
  $('#textMode').hidden = mode !== 'text';
  $('#mediaMode').hidden = mode !== 'media';
  if (mode === 'media') {
    statusMediaItems.splice(0, statusMediaItems.length);
    activeStatusMediaIndex = 0;
    $('#mediaCaption').value = '';
    $('#mediaCaptionDescription').value = '';
    renderStatusMediaEditor();
  }
  $('#composer').classList.add('active');
  syncComposerTabs();
  if (mode === 'text') setTimeout(() => $('#statusText').focus(), 250);
}
function syncComposerTabs() { $$('#composerTabs [data-ctab]').forEach(t => t.classList.toggle('on', t.dataset.ctab === composerMode)); }
function setComposerMode(mode) {
  if (mode === 'voice') { $('#composer').classList.remove('active'); window.netChatOpenVoiceStatus?.(); return; }
  if (mode === composerMode) return;
  composerMode = mode;                                    // switching tabs keeps what was already chosen or typed
  $('#composerTitle').textContent = mode === 'text' ? 'New text status' : 'New media status';
  $('#textMode').hidden = mode !== 'text';
  $('#mediaMode').hidden = mode !== 'media';
  syncComposerTabs();
  if (mode === 'text') setTimeout(() => $('#statusText').focus(), 150);
}
$$('#composerTabs [data-ctab]').forEach(t => t.addEventListener('click', () => setComposerMode(t.dataset.ctab)));

$('#composerClose').onclick = () => $('#composer').classList.remove('active');
$('#chooseStatusMedia').onclick = () => $('#statusMediaPicker').click();
$('#captureStatusPhoto').onclick = () => $('#statusPhotoCapture').click();
$('#recordStatusVideo').onclick = () => $('#statusVideoCapture').click();

function readStatusFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ file, data: reader.result, mime: file.type || '', type: file.type.startsWith('video/') ? 'video' : 'image', overlayText: '', caption: '' });
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

async function addStatusFiles(fileList) {
  const files = Array.from(fileList || []).filter(f => f.type.startsWith('image/') || f.type.startsWith('video/'));
  if (!files.length) return;
  // Limit each batch to keep mobile memory use reasonable.
  if (statusMediaItems.length + files.length > 20) return toast('Choose up to 20 photos/videos per status batch');
  try {
    const added = await Promise.all(files.map(readStatusFile));
    statusMediaItems.push(...added);
    activeStatusMediaIndex = statusMediaItems.length - added.length;
    renderStatusMediaEditor();
  } catch (err) {
    console.error('Could not read status media', err);
    toast('Could not open one of those files');
  }
}

$('#statusMediaPicker').addEventListener('change', e => { addStatusFiles(e.target.files); e.target.value = ''; });
$('#statusPhotoCapture').addEventListener('change', e => { addStatusFiles(e.target.files); e.target.value = ''; });
$('#statusVideoCapture').addEventListener('change', e => { addStatusFiles(e.target.files); e.target.value = ''; });

function renderStatusMediaEditor() {
  const preview = $('#mediaPreview');
  const count = $('#statusMediaCount');
  const item = statusMediaItems[activeStatusMediaIndex];
  if (!item) {
    preview.innerHTML = '<div class="status-media-empty"><span class="material-symbols-outlined">add_photo_alternate</span><b>Add photos and videos</b><small>Select multiple items, then edit each one before posting.</small></div>';
    count.textContent = 'No media selected';
    $('#mediaCaption').value = '';
    $('#mediaCaptionDescription').value = '';
    $('#statusMediaStrip')?.remove();
    return;
  }
  const media = item.type === 'video'
    ? `<video src="${item.data}" muted controls playsinline></video>`
    : `<img src="${item.data}" alt="Selected status media">`;
  preview.innerHTML = `${media}<div class="status-overlay-preview ${item.overlayBgEnabled ? 'has-bg' : ''} bg-${item.overlayBg || 'dark'}" style="display:${item.overlayText ? 'block' : 'none'};left:${item.overlayX ?? 50}%;top:${item.overlayY ?? 45}%">${escapeStatusText(item.overlayText)}</div><button type="button" class="status-remove-current" id="removeCurrentStatusMedia" aria-label="Remove selected media"><span class="material-symbols-outlined">delete</span></button>`;
  count.textContent = `Item ${activeStatusMediaIndex + 1} of ${statusMediaItems.length} selected · tap the picture or highlighted thumbnail for full screen`;
  const openFull = () => { saveCurrentStatusMediaEdits(); openChatMediaViewer(activeStatusMediaIndex, statusMediaItems.map((it) => it.file)); };
  preview.insertAdjacentHTML('beforeend', '<button type="button" class="status-open-full" aria-label="Open full screen"><span class="material-symbols-outlined">fullscreen</span></button>');
  preview.querySelector('.status-open-full').onclick = openFull;
  const picture = preview.querySelector(':scope > img'); if (picture) picture.onclick = openFull;
  $('#mediaCaption').value = item.overlayText || '';
  $('#mediaCaptionDescription').value = item.caption || '';
  $('#overlayBackgroundToggle').checked = !!item.overlayBgEnabled;
  $$('#overlayBgSwatches button').forEach(b => b.classList.toggle('on', b.dataset.bg === (item.overlayBg || 'dark')));
  const remove = $('#removeCurrentStatusMedia');
  if (remove) remove.onclick = () => {
    statusMediaItems.splice(activeStatusMediaIndex, 1);
    activeStatusMediaIndex = Math.max(0, Math.min(activeStatusMediaIndex, statusMediaItems.length - 1));
    renderStatusMediaEditor();
  };
  let strip = $('#statusMediaStrip');
  if (!strip) {
    strip = document.createElement('div'); strip.id = 'statusMediaStrip'; strip.className = 'status-media-strip';
    preview.insertAdjacentElement('afterend', strip);
  }
  strip.innerHTML = statusMediaItems.map((it, i) => `<button type="button" class="status-media-thumb${i === activeStatusMediaIndex ? ' active' : ''}" data-index="${i}" aria-label="Edit item ${i + 1}">${it.type === 'video' ? `<img alt=""><span class="material-symbols-outlined thumb-video">play_circle</span>` : `<img src="${it.data}" alt="">`}<span class="thumb-number">${i + 1}</span></button>`).join('') + '<button type="button" class="status-media-add" id="addMoreStatusMedia" aria-label="Add more media"><span class="material-symbols-outlined">add</span></button>';
  strip.querySelectorAll('[data-index]').forEach(btn => btn.onclick = () => {
    if (Number(btn.dataset.index) === activeStatusMediaIndex) return openFull();
    saveCurrentStatusMediaEdits(); activeStatusMediaIndex = Number(btn.dataset.index); renderStatusMediaEditor();
  });
  statusMediaItems.forEach((it, i) => {
    if (it.type !== 'video') return;
    const img = strip.querySelector(`[data-index="${i}"] img`);
    thumbFor(it.file).then((u) => { if (u && img) img.src = u; });
  });
  $('#addMoreStatusMedia').onclick = () => $('#statusMediaPicker').click();
}
function saveCurrentStatusMediaEdits() {
  const item = statusMediaItems[activeStatusMediaIndex];
  if (!item) return;
  item.overlayText = $('#mediaCaption').value.trim();
  item.caption = $('#mediaCaptionDescription').value.trim();
  const bgToggle = $('#overlayBackgroundToggle'); if (bgToggle) item.overlayBgEnabled = bgToggle.checked;
}
function escapeStatusText(value) {
  return String(value || '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
}
$('#mediaCaption').addEventListener('input', () => {
  const item = statusMediaItems[activeStatusMediaIndex]; if (!item) return;
  item.overlayText = $('#mediaCaption').value;
  const overlay = $('#mediaPreview .status-overlay-preview');
  if (overlay) { overlay.textContent = item.overlayText; overlay.style.display = item.overlayText ? 'block' : 'none'; }
});
$('#mediaCaptionDescription').addEventListener('input', saveCurrentStatusMediaEdits);
$('#overlayBackgroundToggle')?.addEventListener('change', () => {
  const item = statusMediaItems[activeStatusMediaIndex]; if (!item) return;
  item.overlayBgEnabled = $('#overlayBackgroundToggle').checked;
  const overlay = $('#mediaPreview .status-overlay-preview');
  if (overlay) overlay.classList.toggle('has-bg', item.overlayBgEnabled);
});
$('#overlayBgSwatches')?.querySelectorAll('button').forEach(btn => btn.addEventListener('click', () => {
  const item = statusMediaItems[activeStatusMediaIndex]; if (!item) return;
  item.overlayBg = btn.dataset.bg;
  $('#overlayBgSwatches').querySelectorAll('button').forEach(b => b.classList.toggle('on', b === btn));
  const overlay = $('#mediaPreview .status-overlay-preview');
  if (overlay) { overlay.classList.remove('bg-dark','bg-cyan','bg-purple','bg-light'); overlay.classList.add(`bg-${item.overlayBg}`); }
}));
(() => {
  const preview = $('#mediaPreview');
  let drag = null;
  preview?.addEventListener('pointerdown', e => {
    const overlay = e.target.closest('.status-overlay-preview');
    if (!overlay || !statusMediaItems[activeStatusMediaIndex]) return;
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, left: statusMediaItems[activeStatusMediaIndex].overlayX ?? 50, top: statusMediaItems[activeStatusMediaIndex].overlayY ?? 45, rect: preview.getBoundingClientRect() };
    overlay.setPointerCapture?.(e.pointerId);
    e.preventDefault();
  });
  preview?.addEventListener('pointermove', e => {
    if (!drag || drag.id !== e.pointerId) return;
    const item = statusMediaItems[activeStatusMediaIndex]; if (!item) return;
    item.overlayX = Math.max(8, Math.min(92, drag.left + ((e.clientX-drag.x)/drag.rect.width)*100));
    item.overlayY = Math.max(8, Math.min(92, drag.top + ((e.clientY-drag.y)/drag.rect.height)*100));
    const overlay = preview.querySelector('.status-overlay-preview');
    if (overlay) { overlay.style.left = `${item.overlayX}%`; overlay.style.top = `${item.overlayY}%`; }
  });
  const stop = () => { if (drag) saveCurrentStatusMediaEdits(); drag = null; };
  preview?.addEventListener('pointerup', stop); preview?.addEventListener('pointercancel', stop);
})();
$('#mediaPreview').addEventListener('touchstart', e => { window.__statusSwipeX = e.changedTouches[0].clientX; }, { passive: true });
$('#mediaPreview').addEventListener('touchend', e => {
  if (window.__statusSwipeX == null || statusMediaItems.length < 2) return;
  const dx = e.changedTouches[0].clientX - window.__statusSwipeX; window.__statusSwipeX = null;
  if (Math.abs(dx) < 45) return;
  saveCurrentStatusMediaEdits();
  activeStatusMediaIndex = (activeStatusMediaIndex + (dx < 0 ? 1 : -1) + statusMediaItems.length) % statusMediaItems.length;
  renderStatusMediaEditor();
}, { passive: true });

$('#postStatusBtn').onclick = async () => {
  const user = window.netChatAuthUser;
  if (!user) return toast('You must be signed in');
  const postBtn = $('#postStatusBtn');
  if (composerMode === 'text') {
    const txt = $('#statusText').value.trim();
    if (!txt) return toast('Write something first');
    postBtn.disabled = true;
    try {
      await addDoc(collection(db, 'user', user.uid, 'statuses'), { type: 'text', text: txt, background: composerBg, createdAt: serverTimestamp(), expiresAt: new Date(Date.now() + DAY) });
      window.netChatTrackAchievementEvent?.('status');
      $('#statusText').value = ''; $('#charCount').textContent = '0/700';
      $('#composer').classList.remove('active'); await renderMyCard(); toast('Status posted');
    } catch (error) { console.error('STATUS: failed to save text status:', error); toast('Failed to post status'); }
    finally { postBtn.disabled = false; }
    return;
  }
  saveCurrentStatusMediaEdits();
  if (!statusMediaItems.length) return toast('Choose photos or videos first');
  postBtn.disabled = true;
  try {
    for (let i = 0; i < statusMediaItems.length; i++) {
      const item = statusMediaItems[i];
      toast(`Uploading status ${i + 1} of ${statusMediaItems.length}…`);
      const blob = await (await fetch(item.data)).blob();
      const uploaded = await uploadChatMediaToCloudinary(blob);
      await addDoc(collection(db, 'user', user.uid, 'statuses'), {
        type: item.type, mediaUrl: uploaded.url, caption: item.caption || item.overlayText || null,
        textOverlay: item.overlayText || null, mime: item.mime || null,
        textOverlayBg: item.overlayBg || 'dark', textOverlayBgEnabled: !!item.overlayBgEnabled,
        textOverlayX: item.overlayX ?? 50, textOverlayY: item.overlayY ?? 45,
        batchIndex: i, batchSize: statusMediaItems.length,
        createdAt: serverTimestamp(), expiresAt: new Date(Date.now() + DAY)
      });
      window.netChatTrackAchievementEvent?.('status');
    }
    statusMediaItems.splice(0, statusMediaItems.length); activeStatusMediaIndex = 0;
    $('#mediaCaption').value = ''; $('#mediaCaptionDescription').value = '';
    $('#composer').classList.remove('active'); await renderMyCard(); await refreshStatusFeed(); toast('All status items posted');
  } catch (error) { console.error('STATUS: media upload failed:', error); toast('Some items may have posted. Check your status before retrying.'); }
  finally { postBtn.disabled = false; }
};


/* ============================================================
   STATUS VIEWER ENGINE
   ============================================================ */
const viewer = { open: false, pinned: false, mine: false, list: [], idx: 0, raf: null, start: 0, remaining: 0, paused: false, videoEl: null, typing: false, userPaused: false, muted: false };

async function buildQueue(contact) {
  if (contact) {
    return contact.statuses
      .filter(isLive)
      .map(s => ({ ...s, author: contact }));
  }

  const statuses = await loadMyStatuses();
  return statuses
    .filter(isLive)
    .map(s => ({ ...s, author: null }));
}

async function openViewer(contact, startIdx = 0) {
  if (contact?.id && await blockedEitherWay(contact.id)) return toast('No active updates');
  viewer.mine = !contact; viewer.pinned = false;
  viewer.list = await buildQueue(contact);
  if (!viewer.list.length) return toast('No active updates');

  $('#viewer').classList.add('active');
  $('#viewer').classList.toggle('mine', viewer.mine);
  viewer.open = true;
  showItem(startIdx);
}

function closeViewer() {
  viewer.open = false; viewer.typing = false; viewer.paused = false; $('#vMenu') && ($('#vMenu').hidden = true); stopTimer(); killVideo();
  $('#viewer').classList.remove('active', 'paused');
  document.getElementById('updatesScreen')?.classList.remove('st-ghost');
  renderMyCard();
  renderLists();
}

function killVideo() {
  if (viewer.videoEl) {
    viewer.videoEl.pause();
    viewer.videoEl.remove();
    viewer.videoEl = null;
  }
}

function renderProgress() {
  $('#vProgress').innerHTML = viewer.list.map((_, i) =>
    `<div class="v-seg"><i style="width:${i < viewer.idx ? 100 : 0}%"></i></div>`).join('');
}

function showItem(idx) {
  viewer.idx = idx; stopTimer(); killVideo();
  const it = viewer.list[idx];
  renderProgress();

  const author = it.author || {
    name: window.netChatUserData?.userFullname || 'My status',
    color: '#00f0ff',
    img: window.netChatUserData?.profileImage || ''
  };

  const authorImg = it.author
    ? (it.author.profileImage || avatarURI(author.name, author.color))
    : (author.img || avatarURI(author.name, '#00f0ff'));

  $('#vUser').innerHTML = it.author
    ? `<img src="${authorImg}" alt=""><div><b>${esc(author.name)}</b><small>${timeAgo(it.createdAt)}</small></div>`
    : `<img src="${authorImg}" alt=""><div><b>My status</b><small>${expiresIn(it.expiresAt)}</small></div>`;

  $('#vTime').textContent = timeAgo(it.createdAt);
  $('#vCaption').textContent = it.caption || '';

  const stage = $('#vStage');
  stage.querySelectorAll('.v-media, .v-text, .v-status-text-overlay, .nf-voice-stage, .v-vctl').forEach(n => { try { n._nfCleanup?.(); } catch {} n.remove(); });

  let dur = 5000;

  if (it.type === 'text') {
    const div = document.createElement('div');
    div.className = 'v-text';
    div.style.background = TEXT_BGS[it.background || 0];
    div.innerHTML = `<p>${esc(it.text || '')}</p>`;
    stage.prepend(div);
  } else if (it.type === 'image') {
    const mediaSrc = it.mediaUrl || it.content || '';
    if (!mediaSrc) return nextItem();
    const div = document.createElement('div');
    div.className = 'v-media';
    div.innerHTML = `<img class="v-bg" src="${mediaSrc}" alt="" aria-hidden="true"><img class="v-fg" src="${mediaSrc}" alt="">`;
    const fg = div.querySelector('.v-fg');
    if (viewer.pinned) fg.addEventListener('error', () => { if (!fg.isConnected) return; closeViewer(); showStatusUnavailable('The photo for this status could not be loaded.'); }, { once: true });
    const fit = () => div.classList.toggle('portrait', fg.naturalHeight > 0 && fg.naturalWidth / fg.naturalHeight <= 0.62);
    if (fg.complete) fit(); else fg.addEventListener('load', fit, { once: true });
    stage.prepend(div);
  } else if (it.type === 'voice') {
    const mediaSrc = it.mediaUrl || '';
    if (!mediaSrc || !window.netChatRenderVoiceStatus) return nextItem();
    window.netChatRenderVoiceStatus(it, stage, { viewer, startTimer, stopTimer, pauseAll, resumeAll, nextItem });
  } else {
    const mediaSrc = it.mediaUrl || it.content || '';
    if (!mediaSrc) return nextItem();
    const div = document.createElement('div');
    div.className = 'v-media';
    const v = document.createElement('video');
    v.src = mediaSrc;
    v.autoplay = true; v.playsInline = true; v.muted = viewer.muted; v.preload = 'auto'; v.controls = false;
    v.setAttribute('webkit-playsinline', '');
    if (it.mime) v.type = it.mime;
    viewer.userPaused = false;
    const seg = () => $$('#vProgress .v-seg')[viewer.idx]?.firstElementChild;
    v.addEventListener('timeupdate', () => { if (!v.duration || !isFinite(v.duration)) return; const f = seg(); if (f) f.style.width = (v.currentTime / v.duration * 100) + '%'; paintVideoCtl(v); });
    v.addEventListener('ended', () => nextItem());
    v.addEventListener('play', () => paintVideoCtl(v));
    v.addEventListener('pause', () => paintVideoCtl(v));
    v.addEventListener('loadedmetadata', () => { paintVideoCtl(v); div.classList.toggle('portrait', v.videoHeight > 0 && v.videoWidth / v.videoHeight <= 0.62); }, { once: true });
    v.addEventListener('error', () => {
      if (!viewer.pinned) return startTimer(5000);
      if (!v.isConnected) return; closeViewer(); showStatusUnavailable('The video for this status could not be played.');
    }, { once: true });
    v.addEventListener('waiting', () => div.classList.add('buffering'));
    v.addEventListener('playing', () => div.classList.remove('buffering'));
    div.appendChild(v);
    div.insertAdjacentHTML('beforeend', `<div class="v-buffer" aria-hidden="true"><i></i></div>`);
    stage.prepend(div);
    viewer.videoEl = v;
    stage.insertAdjacentHTML('beforeend', `<div class="v-vctl" id="vVideoCtl">
      <button type="button" class="v-vbtn" data-vc="play" aria-label="Pause"><span class="material-symbols-outlined">pause</span></button>
      <span class="v-vtime" data-vc="cur">0:00</span>
      <input type="range" class="v-vseek" data-vc="seek" min="0" max="1000" value="0" step="1" aria-label="Seek">
      <span class="v-vtime" data-vc="dur">0:00</span>
      <button type="button" class="v-vbtn" data-vc="mute" aria-label="Mute"><span class="material-symbols-outlined">${viewer.muted ? 'volume_off' : 'volume_up'}</span></button>
    </div>`);
  }

      if (it.textOverlay) {
    const overlay = document.createElement('div');
    overlay.className = `v-status-text-overlay ${it.textOverlayBgEnabled ? 'has-bg' : ''} bg-${it.textOverlayBg || 'dark'}`;
    overlay.textContent = it.textOverlay;
    overlay.style.left = `${it.textOverlayX ?? 50}%`; overlay.style.top = `${it.textOverlayY ?? 45}%`; overlay.style.right = 'auto';
    stage.appendChild(overlay);
  }

  if (it.author) {
  console.log("STATUS: recording view for:", it.author.id, it.id);
  recordStatusView(it.author.id, it.id);
}

  if (viewer.mine && window.netChatAuthUser) {
    loadStatusViewers(window.netChatAuthUser.uid, it.id)
      .then(vs => { $('#vViewCount').textContent = vs.length; })
      .catch(() => {});
  }

  if (it.type !== 'video' && it.type !== 'voice') startTimer(dur);
}

/* ---------- timer with pause support ---------- */
function startTimer(dur) {
  viewer.remaining = dur; viewer.start = performance.now(); viewer.paused = false;
  $('#viewer').classList.remove('paused');
  tick();
}

function tick() {
  cancelAnimationFrame(viewer.raf);
  const step = t => {
    if (viewer.paused) { viewer.raf = requestAnimationFrame(step); return; }
    const p = Math.min((t - viewer.start) / viewer.remaining, 1);
    const seg = $$('#vProgress .v-seg')[viewer.idx];
    if (seg) seg.firstElementChild.style.width = (p * 100) + '%';
    if (p >= 1) nextItem(); else viewer.raf = requestAnimationFrame(step);
  };
  viewer.raf = requestAnimationFrame(step);
}

function stopTimer() { cancelAnimationFrame(viewer.raf); }

function pauseAll() {
  if (viewer.paused) return;
  viewer.paused = true;
  const seg = $$('#vProgress .v-seg')[viewer.idx];
  if (seg) viewer.remaining *= 1 - (parseFloat(seg.firstElementChild.style.width) || 0) / 100;
  viewer.start = performance.now();
  if (viewer.videoEl) viewer.videoEl.pause();
  $('#viewer').classList.add('paused');
}

function resumeAll() {
  if (!viewer.paused) return;
  if (viewer.typing) return;                       // never run on while the person is writing a reply
  viewer.paused = false; viewer.start = performance.now();
  if (viewer.videoEl && !viewer.userPaused) viewer.videoEl.play().catch(() => {});
  $('#viewer').classList.remove('paused');
}

/* ---------- custom video controller ---------- */
const fmtClock = (t) => { t = Math.max(0, Math.floor(t || 0)); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`; };
function paintVideoCtl(v) {
  const c = $('#vVideoCtl'); if (!c) return;
  const seek = c.querySelector('[data-vc="seek"]');
  if (v.duration && isFinite(v.duration) && !seek.matches(':active')) seek.value = String(Math.round(v.currentTime / v.duration * 1000));
  c.querySelector('[data-vc="cur"]').textContent = fmtClock(v.currentTime);
  c.querySelector('[data-vc="dur"]').textContent = fmtClock(v.duration);
  const pb = c.querySelector('[data-vc="play"]'); pb.querySelector('.material-symbols-outlined').textContent = v.paused ? 'play_arrow' : 'pause'; pb.setAttribute('aria-label', v.paused ? 'Play' : 'Pause');
}
$('#vStage').addEventListener('click', (e) => {
  const b = e.target.closest('[data-vc]'); const v = viewer.videoEl; if (!b || !v) return;
  const a = b.dataset.vc;
  if (a === 'play') { if (v.paused) { viewer.userPaused = false; v.play().catch(() => {}); } else { viewer.userPaused = true; v.pause(); } }
  if (a === 'mute') { viewer.muted = !viewer.muted; v.muted = viewer.muted; b.querySelector('.material-symbols-outlined').textContent = viewer.muted ? 'volume_off' : 'volume_up'; }
});
$('#vStage').addEventListener('input', (e) => {
  const r = e.target.closest('[data-vc="seek"]'); const v = viewer.videoEl; if (!r || !v || !v.duration) return;
  v.currentTime = (Number(r.value) / 1000) * v.duration; paintVideoCtl(v);
});

function nextItem() {
  if (viewer.idx < viewer.list.length - 1) showItem(viewer.idx + 1);
  else closeViewer();
}

function prevItem() { showItem(viewer.idx > 0 ? viewer.idx - 1 : 0); }

/* tap zones + hold-to-pause + swipe-down-to-close */
(() => {
  const stage = $('#vStage');
  let pd = 0, py = 0, swiping = false;

  stage.addEventListener('pointerdown', e => {
    if (e.target.closest('.v-vctl')) { pd = 0; return; }     // the video controller handles its own touches
    pd = performance.now(); py = e.clientY; swiping = false;
    pauseAll();
  });

  stage.addEventListener('pointermove', e => {
    if (!pd) return;
    const dy = e.clientY - py;
    if (dy > 12) swiping = true;
    if (swiping) stage.parentElement.style.transform = `translateY(${Math.max(0, dy)}px)`;
  });

  const end = e => {
    if (!pd) return;
    const held = performance.now() - pd;
    const dy = (e.clientY || py) - py;

    if (swiping && dy > 110) {
      stage.parentElement.style.transform = '';
      pd = 0;
      closeViewer();
      return;
    }

    stage.parentElement.style.transform = '';
    pd = 0;
    resumeAll();

    if (held < 260 && Math.abs(dy) < 12) {
      (e.clientX - stage.getBoundingClientRect().left) < stage.offsetWidth * 0.32
        ? prevItem()
        : nextItem();
    }
  };

  stage.addEventListener('pointerup', end);
  stage.addEventListener('pointercancel', end);
  stage.addEventListener('pointerleave', e => { if (pd) end(e); });
})();

$('#vClose').onclick = closeViewer;
$('#vUser')?.addEventListener('click', async () => {
  const it = viewer.list[viewer.idx]; const uid = it?.author?.id;
  if (!uid) return;
  try {
    const snap = await getDoc(doc(db, 'user', uid)); if (!snap.exists()) return;
    const u = snap.data();
    const av = $('#modalUserAvatar'); if (av) av.src = u.profileImage || 'default-avatar.png';
    const id = $('#modalNetchatId'); if (id) id.textContent = u.netChatID || '';
    const name = $('#modalUserName'); if (name) name.textContent = u.userFullname || 'NetChat User'; window.NFVerify?.mark(name, 'user_' + uid);
    const bio = $('#modalUserBio'); if (bio) bio.textContent = u.about || 'No bio available yet.';
    $('#userProfileModal')?.classList.add('active'); $('#profileBackdrop')?.classList.add('active');
  } catch (error) { console.error('STATUS: profile open failed:', error); }
});

document.addEventListener('keydown', e => {
  if (!viewer.open) return;
  if (e.key === 'Escape') closeViewer();
  if (e.key === 'ArrowRight') nextItem();
  if (e.key === 'ArrowLeft') prevItem();
});

/* ---------- view recording ---------- */
async function recordStatusView(ownerUid, statusId) {
  const me = window.netChatAuthUser;
  if (!me) return;
  if (me.uid === ownerUid) return; // never record the owner

  try {
    await setDoc(
      doc(db, 'user', ownerUid, 'statuses', statusId, 'viewers', me.uid),
      { viewedAt: serverTimestamp() }
    );
    console.log('STATUS: viewer recorded');
  } catch (error) {
    console.error('STATUS: failed to record viewer:', error);
  }
}

async function loadStatusViewers(ownerUid, statusId) {
  try {
    const viewersRef = collection(
      db, 'user', ownerUid, 'statuses', statusId, 'viewers'
    );
    const snapshot = await getDocs(viewersRef);

    const viewers = snapshot.docs.map(viewerDoc => ({
      uid: viewerDoc.id,
      ...viewerDoc.data()
    }));

    console.log('STATUS: viewers loaded:', viewers);
    return viewers;
  } catch (error) {
    console.error('STATUS: failed to load viewers:', error);
    return [];
  }
}

async function refreshViewerQueue() {
  if (viewer.pinned) return;
  viewer.list = await buildQueue(null);
  if (viewer.idx >= viewer.list.length) viewer.idx = 0;
  renderProgress();
  showItem(viewer.idx);
}

/* ---------- status reactions & replies ----------
   They are stored on the status (counts / history) AND sent as a normal chat message to the status owner, shown as a
   quoted "Status" card. The owner taps that card to open the status. */
function statusPreviewText(it) {
  if (it.type === 'text') return (it.text || 'Text status').slice(0, 80);
  if (it.type === 'voice') return 'Voice status';
  return it.caption || (it.type === 'video' ? 'Video status' : 'Photo status');
}
async function sendStatusFeedbackToChat(it, text) {
  const me = window.netChatAuthUser, ownerUid = it.author?.id;
  if (!me || !ownerUid || ownerUid === me.uid || !text) return;
  const chatId = [me.uid, ownerUid].sort().join('_'), chatRef = doc(db, 'chats', chatId);
  const myName = window.netChatUserData?.userFullname || 'NetChat user';
  // Small picture of the exact status (a poster frame for videos). A cut-off URL would be broken, so a too-long one is left out.
  const source = it.type === 'image' || it.type === 'video' ? (it.mediaUrl || it.content || '') : '';
  const small = source ? gridUrl(source, 240) : '';
  const thumb = small.length <= 500 ? small : '';
  const msg = {
    clientId: `st_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, senderId: me.uid, text, media: [], timestamp: serverTimestamp(), status: 'sent',
    replyTo: { messageId: '', senderId: ownerUid, senderName: it.author?.name || '', text: statusPreviewText(it), statusRef: { ownerUid, statusId: it.id, type: it.type || 'text', thumb } }
  };
  const existing = await getDoc(chatRef).catch(() => null);
  if (!existing?.exists()) await setDoc(chatRef, { unreadCount: { [ownerUid]: 0, [me.uid]: 0 }, participants: [me.uid, ownerUid], lastMessage: '', lastMessageSenderId: me.uid, lastMessageAt: serverTimestamp(), lastMessageStatus: 'sent', createdAt: serverTimestamp(), ...window.netChatNewChatTimer() });
  const timed = await getDoc(chatRef);
  const ref = await addDoc(collection(chatRef, 'messages'), { ...msg, ...window.netChatExpiry(timed.data()) });
  await updateDoc(chatRef, { lastMessage: `↩ ${text}`.slice(0, 120), lastMessageSenderId: me.uid, lastMessageAt: serverTimestamp(), lastMessageStatus: 'sent', lastMessageId: ref.id, [`unreadCount.${ownerUid}`]: increment(1) }).catch(() => {});
  void myName;
}
const flashNote = (t) => { const n = $('#vReactionNote'); if (!n) return; n.textContent = t; clearTimeout(flashNote._t); flashNote._t = setTimeout(() => { n.textContent = ''; }, 2200); };
async function writeStatusReaction(reaction) {
  const it = viewer.list[viewer.idx], me = window.netChatAuthUser;
  if (!it || !me) return;
  const ownerUid = it.author?.id || me.uid;
  floatReaction($('#vReactionLayer'), reaction);          // instant feedback; the save below runs as before
  try {
    await setDoc(doc(db,'user',ownerUid,'statuses',it.id,'reactions',me.uid), { uid: me.uid, reaction, createdAt: serverTimestamp() }, { merge: true });
    if (ownerUid !== me.uid) await sendStatusFeedbackToChat(it, reaction).catch((e) => console.warn('STATUS: reaction message not delivered to chat:', e?.code || e));
    flashNote(`Reacted ${reaction}`);
    const btn = $$('.v-reactions button').find((b) => b.dataset.reaction === reaction); btn?.classList.add('pop'); setTimeout(() => btn?.classList.remove('pop'), 500);
  } catch (error) { console.error('STATUS: reaction failed:',error); toast('Could not send reaction'); }
}
$$('.v-reactions button[data-reaction]').forEach(btn => btn.addEventListener('click', () => writeStatusReaction(btn.dataset.reaction)));

/* The app's own emoji board: "+" sends the chosen emoji as a reaction, the smiley inserts it into the reply. */
function holdForTyping(on) { viewer.typing = on; if (on) pauseAll(); else if (!$('#vReplyInput').value.trim()) resumeAll(); }
$('#vReactMore')?.addEventListener('click', () => { holdForTyping(true); window.netChatPickEmoji?.((emoji) => { holdForTyping(false); writeStatusReaction(emoji); }); });
$('#vEmojiBtn')?.addEventListener('click', () => { holdForTyping(true); window.netChatPickEmoji?.((emoji) => { const i = $('#vReplyInput'); i.value = (i.value + emoji).slice(0, 500); i.focus(); }); });
// Tapping the reply box (or the emoji board) pauses the status; leaving it empty resumes.
$('#vReplyInput')?.addEventListener('focus', () => holdForTyping(true));
$('#vReplyInput')?.addEventListener('blur', () => setTimeout(() => { if (document.activeElement?.id !== 'vReplyInput' && !document.querySelector('.clippardy-keyboard-panel.open, .clippardy-keyboard-panel:not([hidden])')) holdForTyping(false); }, 250));
$('#vReplyForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  const it = viewer.list[viewer.idx], me = window.netChatAuthUser, input = $('#vReplyInput');
  const text = input.value.trim(); if (!it || !me || !text) return;
  const ownerUid = it.author?.id || me.uid, btn = $('#vReplyForm .v-send'); btn.disabled = true;
  try {
    await addDoc(collection(db,'user',ownerUid,'statuses',it.id,'replies'), { uid: me.uid, text, createdAt: serverTimestamp() });
    if (ownerUid !== me.uid) await sendStatusFeedbackToChat(it, text);
    input.value = ''; input.blur(); holdForTyping(false); flashNote('Reply sent');
  } catch (error) { console.error('STATUS: reply failed:',error); toast('Could not send reply'); }
  finally { btn.disabled = false; }
});

/* header ⋮ menu: share, repost to my status, save */
const vMenu = $('#vMenu'), vMenuBtn = $('#vShareBtn');
function closeVMenu() { vMenu.hidden = true; vMenuBtn.setAttribute('aria-expanded', 'false'); if (!viewer.typing) resumeAll(); }
vMenuBtn?.addEventListener('click', (e) => {
  e.stopPropagation();
  if (!vMenu.hidden) return closeVMenu();
  const it = viewer.list[viewer.idx];
  $('#vMenuRepost').hidden = viewer.mine || !it || it.type === 'voice';
  $('[data-vmenu="save"]', vMenu).hidden = !it || it.type === 'text' || !(it.mediaUrl || it.content);
  pauseAll(); vMenu.hidden = false; vMenuBtn.setAttribute('aria-expanded', 'true');
});
document.addEventListener('click', (e) => { if (!vMenu.hidden && !e.target.closest('#vMenu')) closeVMenu(); });
vMenu?.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-vmenu]'); if (!b) return; const it = viewer.list[viewer.idx]; closeVMenu(); if (!it) return;
  const a = b.dataset.vmenu;
  if (a === 'share') {
    const shareText = [it.text || it.caption || 'Check out this status on NetChat', it.mediaUrl || ''].filter(Boolean).join('\n');
    try { if (navigator.share) await navigator.share({ title: 'NetChat status', text: shareText, url: it.mediaUrl || location.href }); else if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(shareText); toast('Status link copied'); } else window.prompt('Copy this status link/text:', shareText); }
    catch (error) { if (error?.name !== 'AbortError') { console.error('STATUS: share failed:', error); toast('Could not share status'); } }
  } else if (a === 'repost') {
    const me = window.netChatAuthUser; if (!me) return;
    try {
      // Only fields the Security Rules allow for a status (no extra keys, no nulls).
      const copy = { type: it.type, createdAt: serverTimestamp(), expiresAt: new Date(Date.now() + DAY) };
      ['text', 'caption', 'background', 'mime', 'textOverlay', 'textOverlayBg', 'textOverlayBgEnabled', 'textOverlayX', 'textOverlayY'].forEach((k) => { if (it[k] !== undefined && it[k] !== null && it[k] !== '') copy[k] = it[k]; });
      const mediaUrl = it.mediaUrl || it.content; if (mediaUrl) copy.mediaUrl = mediaUrl;
      await addDoc(collection(db, 'user', me.uid, 'statuses'), copy);
      window.netChatTrackAchievementEvent?.('status'); toast('Added to your status for 24 hours');
    } catch (error) { console.error('STATUS: repost failed:', error); toast('Could not repost this status'); }
  } else if (a === 'save') {
    const url = it.mediaUrl || it.content; if (!url) return;
    const l = document.createElement('a'); l.href = url.replace('/upload/', '/upload/fl_attachment/'); l.download = ''; l.target = '_blank'; l.rel = 'noopener'; document.body.appendChild(l); l.click(); l.remove();
  }
});

/* open a specific status (from a reaction / reply card in a chat).
   Only the status with exactly this id is ever shown. If it is gone, the person is told; nothing else opens in its place. */
function showStatusUnavailable(message, title = 'Status unavailable') {
  document.getElementById('statusUnavailable')?.remove();
  const box = document.createElement('div');
  box.id = 'statusUnavailable'; box.className = 'status-unavailable';
  box.innerHTML = `<div class="su-card" role="alertdialog" aria-modal="true" aria-labelledby="suTitle" aria-describedby="suText">
    <span class="material-symbols-outlined su-icon">hide_image</span><h3 id="suTitle"></h3><p id="suText"></p><button type="button" class="su-ok">OK</button></div>`;
  box.querySelector('h3').textContent = title; box.querySelector('p').textContent = message;
  box.addEventListener('click', (e) => { if (e.target === box || e.target.closest('.su-ok')) box.remove(); });
  box.addEventListener('keydown', (e) => { if (e.key === 'Escape') box.remove(); });
  document.body.appendChild(box); box.querySelector('.su-ok').focus();
}
window.netChatStatusUnavailable = showStatusUnavailable;
const STATUS_GONE = 'This status is no longer available. It was deleted or has expired.';
let statusOpenToken = 0;
window.netChatOpenStatus = async function (ownerUid, statusId) {
  const me = window.netChatAuthUser; if (!me || !ownerUid || !statusId) return;
  const token = ++statusOpenToken;   // a quicker second tap wins over a slower first one
  try {
    const snap = await getDoc(doc(db, 'user', ownerUid, 'statuses', statusId));
    if (token !== statusOpenToken) return;
    if (!snap.exists()) return showStatusUnavailable(STATUS_GONE);
    if (!isLive(snap.data())) return showStatusUnavailable('This status has expired. Statuses last 24 hours.');
    const data = { ...snap.data(), id: snap.id };
    if (data.type !== 'text' && !(data.mediaUrl || data.content)) return showStatusUnavailable('The media for this status is no longer available.');
    let author = null;
    if (ownerUid !== me.uid) {
      const u = await getDoc(doc(db, 'user', ownerUid)).catch(() => null); const ud = u?.exists() ? u.data() : {};
      if (token !== statusOpenToken) return;
      author = { id: ownerUid, name: ud.userFullname || 'NetChat user', profileImage: ud.profileImage || '', color: '#00f0ff' };
    }
    window.netChatCloseFeature?.();
    if (viewer.open) closeViewer();
    viewer.mine = !author; viewer.pinned = true; viewer.list = [{ ...data, author }];
    const host = document.getElementById('updatesScreen');
    if (host && getComputedStyle(host).display === 'none') host.classList.add('st-ghost');   // the viewer sits inside this screen: show only the viewer, not the page
    $('#viewer').classList.add('active'); $('#viewer').classList.toggle('mine', viewer.mine); viewer.open = true; showItem(0);
  } catch (error) {
    if (token !== statusOpenToken) return;
    document.getElementById('updatesScreen')?.classList.remove('st-ghost'); console.error('STATUS: could not open status:', error);
    if (error?.code === 'permission-denied') showStatusUnavailable('You can’t view this status.');
    else showStatusUnavailable('Could not load this status. Check your connection and try again.', 'Could not open status');
  }
};
document.getElementById('chatMessagesBody')?.addEventListener('click', (e) => {
  const card = e.target.closest('.message-reply[data-status-id]'); if (!card) return;
  e.stopPropagation(); e.preventDefault();
  if (card.dataset.storyGroup) {
    if (window.netChatOpenGroupStory) window.netChatOpenGroupStory(card.dataset.storyGroup, card.dataset.statusId, { owner: card.dataset.statusOwner, preview: card.dataset.storyPreview || '', ts: Number(card.dataset.storyTs) || 0 });
    else toast('Group stories are not available right now.');
    return;
  }
  window.netChatOpenStatus(card.dataset.statusOwner, card.dataset.statusId);
}, true);
// keyboard: Enter / Space on the card does the same as a tap
document.getElementById('chatMessagesBody')?.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const card = e.target.closest?.('.message-reply[data-status-id]'); if (!card) return;
  e.preventDefault(); card.click();
}, true);

/* ============================================================
   OWN-STATUS TOOLS: viewers / add / repost / delete
   ============================================================ */
/* The viewers sheet opens at once (with a skeleton) and fills in as the names arrive. Tapping a viewer opens a chat with them;
   tapping their photo opens their profile card instead. While it is open on your own status, the status waits. */
const viewerProfileCache = new Map();
async function viewerProfile(uid) {
  if (viewerProfileCache.has(uid)) return viewerProfileCache.get(uid);
  let p = { name: 'NetChat User', img: '' };
  try { const u = await getDoc(doc(db, 'user', uid)); if (u.exists()) { const d = u.data(); p = { name: d.userFullname || p.name, img: d.profileImage || '' }; } } catch {}
  viewerProfileCache.set(uid, p);
  return p;
}
let viewersToken = 0, viewersPaused = false;
async function showViewersSheet(statusId, { pause = true } = {}) {
  const me = window.netChatAuthUser; if (!me || !statusId) return;
  const token = ++viewersToken;
  viewersPaused = pause && viewer.open;
  if (viewersPaused) pauseAll();
  const known = viewer.open ? $('#vViewCount')?.textContent : '';
  $('#viewersCount').textContent = known && known !== '0' ? known : '…';
  $('#viewersList').innerHTML = skeletonRows(3);
  openSheet($('#viewersSheet'), $('#viewersBk'));
  const docs = await loadStatusViewers(me.uid, statusId);
  if (token !== viewersToken) return;
  docs.sort((a, b) => statusTime(b.viewedAt) - statusTime(a.viewedAt));
  $('#viewersCount').textContent = docs.length;
  if (!docs.length) { $('#viewersList').innerHTML = '<div class="status-empty">No views yet</div>'; return; }
  const profiles = await Promise.all(docs.map(v => viewerProfile(v.uid)));
  if (token !== viewersToken) return;
  $('#viewersList').innerHTML = docs.map((v, i) => {
    const p = profiles[i];
    return `<div class="viewer-row" role="button" tabindex="0" data-uid="${esc(v.uid)}" aria-label="Message ${esc(p.name)}"><button type="button" class="vr-ava" data-profile="1" aria-label="View profile"><img src="${esc(p.img || avatarURI(p.name, '#00a884'))}" alt=""></button><span class="vr-meta"><b>${esc(p.name)}</b><small>Seen ${v.viewedAt ? timeAgo(v.viewedAt) : 'just now'}</small></span><span class="vr-msg material-symbols-outlined" aria-hidden="true">chat</span></div>`;
  }).join('');
}
function closeViewersSheet() {
  viewersToken++;
  closeSheet($('#viewersSheet'), $('#viewersBk'));
  if (viewersPaused) { viewersPaused = false; if (viewer.open && !viewer.typing) resumeAll(); }
}
$('#vViewersBtn').onclick = () => { const it = viewer.list[viewer.idx]; if (it) showViewersSheet(it.id); };
$('#viewersBk').onclick = closeViewersSheet;
$('#viewersList')?.addEventListener('click', async e => {
  const row = e.target.closest('[data-uid]'); if (!row) return;
  const uid = row.dataset.uid, me = window.netChatAuthUser, wantProfile = !!e.target.closest('[data-profile]');
  if (!me || !uid) return;
  try {
    const snap = await getDoc(doc(db, 'user', uid)); if (!snap.exists()) return toast('This person is no longer available');
    const u = snap.data();
    if (wantProfile) {
      $('#modalUserAvatar').src = u.profileImage || 'default-avatar.png'; $('#modalNetchatId').textContent = u.netChatID || ''; $('#modalUserName').textContent = u.userFullname || 'NetChat User';
      window.NFVerify?.mark($('#modalUserName'), 'user_' + snap.id); $('#modalUserBio').textContent = u.about || 'No bio available yet.';
      $('#userProfileModal')?.classList.add('active'); $('#profileBackdrop')?.classList.add('active');
      return;
    }
    closeViewersSheet(); if (viewer.open) closeViewer();
    await window.netChatOpenConversation({ ...u, uid, isGroup: false }, [me.uid, uid].sort().join('_'), { focus: true });
  } catch (error) { console.error('STATUS: could not open chat with viewer:', error); toast('Could not open the chat'); }
});
$('#viewersList')?.addEventListener('keydown', e => { if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('.viewer-row')) { e.preventDefault(); e.target.click(); } });

$('#vAddMoreBtn').onclick = e => {
  e.stopPropagation();
  if (viewer.open) closeViewer();                         // the sheet and composer used to open behind the full-screen viewer
  openSheet($('#createSheet'), $('#createSheetBk'));
};

/* repost — creates a NEW real Firestore status with a fresh 24h window */
$('#vRepostBtn').onclick = async () => {
  const it = viewer.list[viewer.idx];
  const me = window.netChatAuthUser;
  if (!it || !me) return;

  try {
    await addDoc(collection(db, 'user', me.uid, 'statuses'), {
      type: it.type,
      text: it.text || null,
      background: (it.background ?? null),
      mediaUrl: it.mediaUrl || null,
      caption: it.caption || null,
      createdAt: serverTimestamp(),
      expiresAt: new Date(Date.now() + DAY)
    });
    window.netChatTrackAchievementEvent?.("status");

    await renderMyCard();
    await refreshViewerQueue();
    toast('Reposted — visible for another 24h');
  } catch (error) {
    console.error('STATUS: repost failed:', error);
    toast('Failed to repost');
  }
};

/* delete with confirm */
$('#vDeleteBtn').onclick = () => $('#confirmBk').classList.add('show');
$('#confirmNo').onclick = () => $('#confirmBk').classList.remove('show');
$('#confirmBk').addEventListener('click', e => {
  if (e.target === $('#confirmBk')) $('#confirmBk').classList.remove('show');
});

$('#confirmYes').onclick = async () => {
  const it = viewer.list[viewer.idx];
  const user = window.netChatAuthUser;
  if (!user) return toast('You must be signed in');

  try {
    await deleteDoc(doc(db, 'user', user.uid, 'statuses', it.id));
  } catch (error) {
    console.error('STATUS: failed to delete status:', error);
    $('#confirmBk').classList.remove('show');
    return toast('Failed to delete status');
  }

  viewer.list = viewer.pinned ? [] : await buildQueue(null);
  $('#confirmBk').classList.remove('show');

  if (!viewer.list.length) {
    closeViewer();
    renderMyCard();
    toast('Status deleted');
  } else {
    showItem(Math.min(viewer.idx, viewer.list.length - 1));
    renderMyCard();
    toast('Status deleted');
  }
};

/* ============================================================
   PRIVACY SHEET — saved audience + accepted-contact picker
   ============================================================ */
let pendingPrivacy = { ...STATUS_PRIVACY_DEFAULT };
let privacyContacts = [];
const privacyPicker = $('#privacyContactPicker');

async function loadAcceptedContactsForPrivacy() {
  const me = window.netChatAuthUser;
  if (!me) return [];
  const snap = await getDocs(collection(db, 'user', me.uid, 'contacts'));
  const accepted = snap.docs.filter(d => d.data().status === 'accepted');
  return Promise.all(accepted.map(async d => {
    const userSnap = await getDoc(doc(db, 'user', d.id));
    if (!userSnap.exists()) return null;
    const data = userSnap.data();
    return { uid: d.id, name: data.userFullname || 'NetChat User', image: data.profileImage || '' };
  })).then(rows => rows.filter(Boolean).sort((a,b) => a.name.localeCompare(b.name)));
}

function renderPrivacyContactPicker() {
  const mode = pendingPrivacy.mode;
  const chosen = mode === 'only' ? pendingPrivacy.included : pendingPrivacy.excluded;
  $('#privacyPickerTitle').textContent = mode === 'only' ? 'Only share with…' : 'Hide status from…';
  $('#privacyPickerHint').textContent = mode === 'only' ? 'Only selected accepted contacts can see your status.' : 'Selected accepted contacts will not see your status.';
  $('#privacyContactList').innerHTML = privacyContacts.length ? privacyContacts.map(c => `
    <label class="privacy-contact-row">
      <img src="${esc(c.image || avatarURI(c.name, '#00f0ff'))}" alt="">
      <span>${esc(c.name)}</span>
      <input type="checkbox" data-uid="${c.uid}" ${chosen.includes(c.uid) ? 'checked' : ''}>
    </label>`).join('') : '<div class="status-empty">No accepted contacts yet.</div>';
  privacyPicker.hidden = false;
}

$('#privacyRow').onclick = async () => {
  const me = window.netChatAuthUser; if (!me) return;
  try {
    const snap = await getDoc(doc(db, 'user', me.uid));
    pendingPrivacy = { ...STATUS_PRIVACY_DEFAULT, ...((snap.exists() && snap.data().statusPrivacy) || {}) };
    $$('input[name="privacy"]').forEach(r => r.checked = r.value === pendingPrivacy.mode);
    $('#privacyLabel').textContent = PRIVACY_LABELS[pendingPrivacy.mode];
    privacyPicker.hidden = true;
    openSheet($('#privacySheet'), $('#privacyBk'));
  } catch (error) { console.error('STATUS: privacy load failed:', error); toast('Could not load status privacy'); }
};

$$('input[name="privacy"]').forEach(r => r.addEventListener('change', async () => {
  pendingPrivacy.mode = r.value;
  if (r.value === 'contacts') {
    pendingPrivacy.excluded = []; pendingPrivacy.included = [];
    try {
      await setDoc(doc(db, 'user', window.netChatAuthUser.uid), { statusPrivacy: pendingPrivacy }, { merge: true });
      $('#privacyLabel').textContent = PRIVACY_LABELS.contacts;
      privacyPicker.hidden = true; closeSheet($('#privacySheet'), $('#privacyBk'));
      toast('Status shared with all accepted contacts');
    } catch (error) { console.error('STATUS: privacy save failed:', error); toast('Failed to update privacy'); }
    return;
  }
  try { privacyContacts = await loadAcceptedContactsForPrivacy(); renderPrivacyContactPicker(); }
  catch (error) { console.error('STATUS: contacts load failed:', error); toast('Could not load accepted contacts'); }
}));

$('#savePrivacySelection')?.addEventListener('click', async () => {
  const me = window.netChatAuthUser; if (!me) return;
  const selected = $$('#privacyContactList input[type="checkbox"]:checked').map(input => input.dataset.uid);
  if (pendingPrivacy.mode === 'only') pendingPrivacy.included = selected;
  else pendingPrivacy.excluded = selected;
  try {
    await setDoc(doc(db, 'user', me.uid), { statusPrivacy: pendingPrivacy }, { merge: true });
    window.netChatUserData = { ...(window.netChatUserData || {}), statusPrivacy: pendingPrivacy };
    $('#privacyLabel').textContent = PRIVACY_LABELS[pendingPrivacy.mode];
    closeSheet($('#privacySheet'), $('#privacyBk'));
    toast(pendingPrivacy.mode === 'only' ? `Sharing with ${selected.length} selected contact(s)` : `Hiding from ${selected.length} selected contact(s)`);
    await refreshStatusFeed();
  } catch (error) { console.error('STATUS: privacy save failed:', error); toast('Failed to save status audience'); }
});

$('#privacyBk').onclick = () => closeSheet($('#privacySheet'), $('#privacyBk'));

/* my avatar: offline fallback */
(() => {
  const img = $('#myAvatarImg');
  if (!img) return;
  img.onerror = () => {
    const d = document.createElement('div');
    d.className = 'avatar-fallback';
    d.textContent = 'ME';
    img.replaceWith(d);
  };
  if (!img.complete || img.naturalWidth === 0) img.onerror();
})();

/* ============================================================
   NETCHAT SYSTEM INBOX SCREEN
   ============================================================ */
const netChatSystemScreen = document.getElementById("netChatSystemScreen");
const closeNetChatSystemBtn = document.getElementById("closeNetChatSystemBtn");

function openNetChatSystem() {
  if (!netChatSystemScreen) return;
  netChatSystemScreen.style.display = "flex";
  renderNetChatSystemItems();
}

function closeNetChatSystem() {
  if (!netChatSystemScreen) return;
  netChatSystemScreen.style.display = "none"
}

closeNetChatSystemBtn?.addEventListener("click", closeNetChatSystem);




















const chatMediaPreview = document.getElementById("chatMediaPreview");
const chatMediaPreviewList = document.getElementById("chatMediaPreviewList");

const chatImageBtn = document.getElementById("chatImageBtn");
const chatImageInput = document.getElementById("chatImageInput");

const chatGalleryBtn = document.getElementById("chatGalleryBtn");
const chatGalleryInput = document.getElementById("chatGalleryInput");

const chatMediaViewer = document.getElementById("chatMediaViewer");
const chatMediaViewerContent = document.getElementById("chatMediaViewerContent");
const chatMediaViewerCounter = document.getElementById("chatMediaViewerCounter");
const chatMediaViewerClose = document.getElementById("chatMediaViewerClose");

let selectedChatMedia = [];
let chatMediaViewerIndex = 0;
let chatMediaViewerUrl = null;


// ===============================
// CAMERA BUTTON
// ===============================

if (chatImageBtn && chatImageInput) {
  chatImageBtn.addEventListener("click", () => {
    chatImageInput.click();
  });
}


// ===============================
// GALLERY BUTTON
// ===============================

if (chatGalleryBtn && chatGalleryInput) {
  chatGalleryBtn.addEventListener("click", () => {
    chatGalleryInput.click();
  });
}


// ===============================
// CAMERA SELECTION
// ===============================

const MAX_PHOTOS_PER_SEND = LIMITS.images, MAX_VIDEOS_PER_SEND = LIMITS.videos;
/* Adds newly picked files to the current selection. Only files that would break a limit are rejected, and the toast says which limit. */
function addChatMedia(incoming) {
  const result = validateMediaSelection(selectedChatMedia, incoming);
  if (result.message) toast(result.message);
  selectedChatMedia = result.accepted;
  return result;
}
window.netChatLimitMedia = (files) => validateMediaSelection([], files).accepted;
chatImageInput?.addEventListener("click", () => { chatImageInput.value = ""; });
chatGalleryInput?.addEventListener("click", (event) => {
  // Browsers can't limit how many files their picker lets you tick, so: don't open it at all when the selection is full,
  // and trim any over-selection immediately after the pick (see addChatMedia).
  if (selectedChatMedia.length >= selectionCap(selectedChatMedia)) {
    event.preventDefault();
    toast(selectedChatMedia.some((f) => kindOfFile(f) === "video") ? `You can send up to ${LIMITS.mixedTotal} photos and videos together.` : `You can select up to ${LIMITS.images} images at a time.`);
    return;
  }
  chatGalleryInput.value = "";   // reset lazily, right before the next pick
});
chatImageInput?.addEventListener("change", () => {
  const picked = Array.from(chatImageInput.files || []);
  if (!picked.length) return;
  addChatMedia(picked);
  renderChatMediaPreview();
});


// ===============================
// GALLERY SELECTION
chatGalleryInput?.addEventListener("change", () => {
  const picked = Array.from(chatGalleryInput.files || []);
  if (!picked.length) return;
  addChatMedia(picked);
  renderChatMediaPreview();
});


// ===============================
// RENDER MEDIA PREVIEW
// ===============================

function renderChatMediaPreview() {
  if (!chatMediaPreview || !chatMediaPreviewList) return;
  const scrolled = chatMediaPreviewList.scrollLeft;
  let counter = chatMediaPreview.querySelector(".chat-media-count");
  if (!counter) { counter = document.createElement("div"); counter.className = "chat-media-count"; counter.setAttribute("aria-live", "polite"); chatMediaPreview.prepend(counter); }
  const total = selectedChatMedia.length;
  counter.textContent = total ? `${total} selected${describeCounts(selectedChatMedia) ? ` · ${describeCounts(selectedChatMedia)}` : ""} · tap to preview` : "";

  chatMediaPreviewList.replaceChildren(...selectedChatMedia.map((file, index) => {
    const kind = kindOfFile(file);
    const item = document.createElement("div");
    item.className = "chat-media-preview-item";

    const open = document.createElement("button");
    open.type = "button"; open.className = "chat-media-open";
    open.setAttribute("aria-label", `Preview ${index + 1} of ${total}: ${file.name || kind}`);
    if (kind === "image" || kind === "video") {
      open.innerHTML = `<span class="nx-pg-skel"></span><img alt="" hidden>${kind === "video" ? `<span class="material-symbols-outlined nx-pg-play">play_arrow</span>` : ""}`;
      thumbFor(file).then((u) => {
        const img = open.querySelector("img"); if (!img) return;
        const noPicture = () => { item.classList.add("ready"); img.remove(); open.insertAdjacentHTML("afterbegin", `<span class="nx-pg-fallback-icon"><span class="material-symbols-outlined">${kind === "video" ? "videocam" : "image"}</span></span>`); };
        if (!u && kind === "video") return noPicture();
        img.onload = () => item.classList.add("ready");
        img.onerror = noPicture;
        img.src = u || URL.createObjectURL(file); img.hidden = false;
      });
    } else {
      open.innerHTML = `<span class="chat-media-file"><span class="material-symbols-outlined">description</span><small></small></span>`;
      open.querySelector("small").textContent = file.name || "File";
    }
    open.addEventListener("click", () => openChatMediaViewer(selectedChatMedia.indexOf(file)));

    const number = document.createElement("span");
    number.className = "chat-media-number"; number.textContent = index + 1;

    const removeBtn = document.createElement("button");
    removeBtn.type = "button"; removeBtn.className = "chat-media-remove";
    removeBtn.setAttribute("aria-label", `Remove ${index + 1}: ${file.name || kind}`);
    removeBtn.innerHTML = `<span class="material-symbols-outlined">close</span>`;
    removeBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      const at = selectedChatMedia.indexOf(file);   // by the file itself, so no other selection can be removed
      if (at === -1) return;
      releaseThumbs([file]);
      selectedChatMedia = selectedChatMedia.filter((f) => f !== file);
      renderChatMediaPreview();
    });

    item.append(open, number, removeBtn);
    return item;
  }));

  chatMediaPreview.hidden = total === 0;
  chatMediaPreviewList.scrollLeft = scrolled;
}

// Allow the sticker picker (loaded as a separate module) to add media to the
// existing composer without bypassing the normal preview/send pipeline.
window.netChatSetComposerMedia = function (files, { append = true } = {}) {
  const incoming = Array.from(files || []).filter((file) => file instanceof File);
  if (!incoming.length) return false;
  selectedChatMedia = append ? [...selectedChatMedia, ...incoming] : incoming;
  renderChatMediaPreview();
  return true;
};


// ===============================
// OPEN MEDIA VIEWER  (chat selection and status selection share it)
// ===============================

let chatMediaViewerFiles = [];

function openChatMediaViewer(index, files = selectedChatMedia) {
  const file = files[index];
  if (!file) return;
  if (chatMediaViewer.parentElement !== document.body) document.body.appendChild(chatMediaViewer);   // full screen, never boxed in by a panel
  closeChatMediaViewer();
  chatMediaViewerFiles = [...files];
  chatMediaViewerIndex = index;
  chatMediaViewerUrl = URL.createObjectURL(file);

  const kind = kindOfFile(file);
  const cannot = (text) => { const p = document.createElement("p"); p.className = "chat-media-viewer-note"; p.textContent = text; chatMediaViewerContent.replaceChildren(p); };
  if (kind === "image") {
    const image = document.createElement("img");
    image.alt = file.name || "Selected image";
    image.onerror = () => { if (image.isConnected) cannot("This photo format can’t be previewed on this device. It is still selected."); };
    image.src = chatMediaViewerUrl;
    chatMediaViewerContent.appendChild(image);
  } else if (kind === "video") {
    const video = document.createElement("video");
    video.controls = true; video.playsInline = true; video.preload = "metadata";
    video.addEventListener("error", () => { if (video.isConnected) cannot("This video can’t be played on this device. It is still selected."); });
    chatMediaViewerContent.appendChild(video);
    video.src = chatMediaViewerUrl;
  } else cannot(file.name || "File");

  chatMediaViewerCounter.textContent = `${index + 1} of ${files.length}`;
  $("#chatMediaViewerPrev").hidden = index === 0;
  $("#chatMediaViewerNext").hidden = index === files.length - 1;
  chatMediaViewer.hidden = false;
}


// ===============================
// CLOSE MEDIA VIEWER
// ===============================

function closeChatMediaViewer() {
  chatMediaViewer.hidden = true;
  chatMediaViewerContent.querySelector("video")?.pause();
  chatMediaViewerContent.innerHTML = "";
  if (chatMediaViewerUrl) { URL.revokeObjectURL(chatMediaViewerUrl); chatMediaViewerUrl = null; }
}

let chatMediaTouchStartX = 0;
let chatMediaTouchEndX = 0;

chatMediaViewerContent.addEventListener("touchstart", (event) => {
  chatMediaTouchStartX = event.touches[0].clientX;
});

chatMediaViewerContent.addEventListener("touchend", (event) => {
  chatMediaTouchEndX = event.changedTouches[0].clientX;

  const swipeDistance =
    chatMediaTouchEndX - chatMediaTouchStartX;

  // Ignore very small movements, and drags on a video (seeking)
  if (Math.abs(swipeDistance) < 50 || event.target.closest("video")) return;

  if (swipeDistance < 0) {
    // Swipe left → next media
    showNextChatMedia();
  } else {
    // Swipe right → previous media
    showPreviousChatMedia();
  }
});


function showNextChatMedia() {
  openChatMediaViewer(chatMediaViewerIndex + 1, chatMediaViewerFiles);
}

function showPreviousChatMedia() {
  openChatMediaViewer(chatMediaViewerIndex - 1, chatMediaViewerFiles);
}

document.getElementById("chatMediaViewerPrev")?.addEventListener("click", showPreviousChatMedia);
document.getElementById("chatMediaViewerNext")?.addEventListener("click", showNextChatMedia);
document.addEventListener("keydown", (event) => {
  if (chatMediaViewer.hidden) return;
  if (event.key === "Escape") closeChatMediaViewer();
  if (event.key === "ArrowRight") showNextChatMedia();
  if (event.key === "ArrowLeft") showPreviousChatMedia();
});

chatMediaViewerClose?.addEventListener(
  "click",
  closeChatMediaViewer
);























// ============================================================
// WHATSAPP-STYLE MEDIA FEED & LIGHTBOX ENGINE
// ============================================================

// State Tracking
let currentFeedMedia = [];
let currentFeedSender = "";
let currentFeedMessageId = null;
let currentLightboxIndex = 0;
let longPressTimer = null;

// DOM Elements
const mediaFeedModal = document.getElementById("mediaFeedModal");
const closeMediaFeedBtn = document.getElementById("closeMediaFeedBtn");
const mediaFeedSenderName = document.getElementById("mediaFeedSenderName");
const mediaFeedMetaCount = document.getElementById("mediaFeedMetaCount");
const mediaFeedBody = document.getElementById("mediaFeedBody");
const mediaReactionPopup = document.getElementById("mediaReactionPopup");

const mediaLightboxModal = document.getElementById("mediaLightboxModal");
const closeLightboxBtn = document.getElementById("closeLightboxBtn");
const lightboxSenderName = document.getElementById("lightboxSenderName");
const lightboxTimestamp = document.getElementById("lightboxTimestamp");
const lightboxMediaContent = document.getElementById("lightboxMediaContent");

// ------------------------------------------------------------
// 1. OPEN VERTICAL MEDIA FEED
// ------------------------------------------------------------
function openMediaFeed(mediaList, senderName, messageId) {
  if (!mediaList || !mediaList.length) return;

  currentFeedMedia = mediaList;
  currentFeedSender = senderName || "Media";
  currentFeedMessageId = messageId || null;

  // Calculate Photos vs Videos count
  const photoCount = mediaList.filter(m => m.resourceType !== "video").length;
  const videoCount = mediaList.filter(m => m.resourceType === "video").length;

  const countParts = [];
  if (photoCount > 0) countParts.push(`${photoCount} photo${photoCount > 1 ? "s" : ""}`);
  if (videoCount > 0) countParts.push(`${videoCount} video${videoCount > 1 ? "s" : ""}`);

  mediaFeedSenderName.textContent = currentFeedSender;
  mediaFeedMetaCount.textContent = countParts.join(", ");

  // Render vertical list
  mediaFeedBody.innerHTML = mediaList.map((media, index) => {
    const isVideo = media.resourceType === "video";
    return `
      <div class="media-feed-item" data-index="${index}">
        ${
          isVideo
            ? `<video src="${escapeHTML(media.url)}#t=0.1" preload="metadata" muted playsinline></video><span class="material-symbols-outlined media-feed-play">play_arrow</span>`
            : `<img src="${escapeHTML(media.url)}" alt="Media item">`
        }
      </div>
    `;
  }).join("");

  // Attach click & long-press event listeners
  const sourceDoc = (window.currentChatSnapshotDocs || []).find((d) => d.id === currentFeedMessageId);
  const rawIndexOf = (index) => { const raw = sourceDoc?.data().media || []; const u = mediaList[index]?.url; const i = raw.findIndex((m) => m?.url === u); return i >= 0 ? i : undefined; };
  mediaFeedBody.querySelectorAll(".media-feed-item").forEach((item) => {
    const index = parseInt(item.dataset.index, 10);
    const open = (x, y) => openMessageActions(currentFeedMessageId, x, y, rawIndexOf(index));

    // Long press (touch) or right-click (desktop): the same message menu, aimed at THIS image/video
    item.addEventListener("touchstart", (e) => { longPressTimer = setTimeout(() => open(e.touches[0].clientX, e.touches[0].clientY), 500); }, { passive: true });
    item.addEventListener("touchend", () => clearTimeout(longPressTimer));
    item.addEventListener("touchmove", () => clearTimeout(longPressTimer));
    item.addEventListener("contextmenu", (e) => { e.preventDefault(); open(e.clientX, e.clientY); });

    const replyBtn = document.createElement("button");
    replyBtn.type = "button"; replyBtn.className = "media-feed-reply"; replyBtn.setAttribute("aria-label", "Reply to this item");
    replyBtn.innerHTML = `<span class="material-symbols-outlined">reply</span><span>Reply</span>`;
    replyBtn.addEventListener("click", (e) => { e.stopPropagation(); mediaFeedModal.hidden = true; startReplyTo(currentFeedMessageId, rawIndexOf(index)); });
    item.appendChild(replyBtn);

    // Tap Handler (Open Lightbox)
    item.addEventListener("click", (e) => {
      if (e.target.closest(".media-feed-reply")) return;
      openLightbox(index);
    });
  });

  mediaFeedModal.hidden = false;
}
window.netChatOpenMediaAt = (list, index, messageId) => {
  const d = (window.currentChatSnapshotDocs || []).find((x) => x.id === messageId);
  const who = d?.data().senderId === window.netChatAuthUser?.uid ? "You" : (senderProfileCache.get(d?.data().senderId)?.userFullname || activeTargetUser?.userFullname || "Media");
  openMediaViewer(list, index, who, messageId);
};

// Close Vertical Feed
closeMediaFeedBtn?.addEventListener("click", () => {
  mediaFeedModal.hidden = true;
  hideReactionPopup();
});


// ------------------------------------------------------------
// 2. REACTION POPUP (LONG-PRESS)
// ------------------------------------------------------------
function showReactionPopup(x, y) {
  if (!mediaReactionPopup) return;
  mediaReactionPopup.style.top = `${Math.max(20, y - 60)}px`;
  mediaReactionPopup.style.left = `${Math.min(window.innerWidth - 300, Math.max(10, x - 140))}px`;
  mediaReactionPopup.hidden = false;
}

function hideReactionPopup() {
  if (mediaReactionPopup) mediaReactionPopup.hidden = true;
}

document.addEventListener("click", (e) => {
  if (mediaReactionPopup && !mediaReactionPopup.contains(e.target)) {
    hideReactionPopup();
  }
});


// ------------------------------------------------------------
// 3. FULL-SCREEN LIGHTBOX GALLERY (SWIPE VIEW)
// ------------------------------------------------------------
function openMediaViewer(list, index, senderName, messageId) {
  if (!list?.[index]) return;
  currentFeedMedia = list; currentFeedSender = senderName || "Media"; currentFeedMessageId = messageId || null;
  mediaFeedModal.hidden = true;
  mediaLightboxModal.classList.remove("lb-bare");
  openLightbox(index);
}
function lbWhen(index) {
  const sent = lbMessageDoc()?.data({ serverTimestamps: "estimate" }).timestamp?.toDate?.();
  let when = "";
  if (sent) {
    const time = sent.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    when = Date.now() - sent.getTime() < 60000 ? "Just now" : sent.toDateString() === new Date().toDateString() ? `Today, ${time}` : `${sent.toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" })}, ${time}`;
  }
  const place = currentFeedMedia.length > 1 ? `${index + 1} of ${currentFeedMedia.length}` : "";
  return [when, place].filter(Boolean).join(" · ");
}
/* ---- video controls: centre play/pause, time, seek bar, speed ---- */
const lbVideo = () => lightboxMediaContent.querySelector("video");
const lbClock = (t) => { t = Number.isFinite(t) ? Math.floor(t) : 0; return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`; };
const LB_SPEEDS = [1, 1.5, 2];
let lbSpeed = 1;
function lbPaintVideo() {
  const v = lbVideo(); if (!v) return;
  const length = Number.isFinite(v.duration) ? v.duration : 0, seek = document.getElementById("lbSeek");
  document.getElementById("lbCur").textContent = lbClock(v.currentTime);
  document.getElementById("lbDur").textContent = lbClock(length);
  seek.value = length ? Math.round((v.currentTime / length) * 1000) : 0;
  seek.style.setProperty("--done", `${seek.value / 10}%`);
  const play = document.getElementById("lbPlay");
  play.querySelector("span").textContent = v.paused ? "play_arrow" : "pause";
  play.setAttribute("aria-label", v.paused ? "Play" : "Pause");
}
function lbSetupVideo() {
  const v = lbVideo();
  document.getElementById("lbPlay").hidden = document.getElementById("lbVideoBar").hidden = !v;
  if (!v) return;
  v.playbackRate = lbSpeed;
  ["loadedmetadata", "durationchange", "timeupdate", "play", "pause", "ended"].forEach((name) => v.addEventListener(name, lbPaintVideo));
  v.addEventListener("loadedmetadata", () => { v.playbackRate = lbSpeed; });
  v.addEventListener("error", () => {
    if (!v.isConnected) return;
    v.replaceWith(Object.assign(document.createElement("div"), { className: "lb-missing", textContent: "This video can’t be played" }));
    lbSetupVideo();
  });
  lbPaintVideo();
  v.play().catch(() => lbPaintVideo());
}
document.getElementById("lbPlay")?.addEventListener("click", () => { const v = lbVideo(); if (!v) return; if (v.paused) v.play().catch(() => {}); else v.pause(); });
document.getElementById("lbSeek")?.addEventListener("input", (e) => { const v = lbVideo(); if (v && Number.isFinite(v.duration)) { v.currentTime = (e.target.value / 1000) * v.duration; lbPaintVideo(); } });
document.getElementById("lbSpeed")?.addEventListener("click", (e) => {
  lbSpeed = LB_SPEEDS[(LB_SPEEDS.indexOf(lbSpeed) + 1) % LB_SPEEDS.length];
  e.currentTarget.textContent = `${lbSpeed.toFixed(1)}x`;
  if (lbVideo()) lbVideo().playbackRate = lbSpeed;
});
/* one tap on the photo or video hides every button, the next tap brings them back */
document.getElementById("lightboxViewport")?.addEventListener("click", (e) => {
  if (e.target.closest("button")) return;
  const typing = document.activeElement?.id === "lightboxReplyInput";
  if (typing) return document.activeElement.blur();
  mediaLightboxModal.classList.toggle("lb-bare");
});
function openLightbox(index) {
  if (index < 0 || index >= currentFeedMedia.length) return;

  currentLightboxIndex = index;
  const media = currentFeedMedia[index];
  const isVideo = media.resourceType === "video";

  lightboxSenderName.textContent = currentFeedSender;
  lightboxTimestamp.textContent = lbWhen(index);

  lightboxMediaContent.innerHTML = isVideo
    ? `<video src="${escapeHTML(media.url)}" preload="auto" playsinline></video>`
    : `<img src="${escapeHTML(media.url)}" alt="Full view" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'lb-missing',textContent:'This file is no longer available'}))">`;

  mediaLightboxModal.hidden = false;
  paintLightbox();
  lbSetupVideo();
}
/* ---- lightbox controls: star · forward · more · reactions · reply (all real actions) ---- */
const lbMessageDoc = () => (window.currentChatSnapshotDocs || []).find((d) => d.id === currentFeedMessageId);
function lbRawIndex() {
  const raw = lbMessageDoc()?.data().media || [], url = currentFeedMedia[currentLightboxIndex]?.url;
  const i = raw.findIndex((m) => m?.url === url); return i >= 0 ? i : undefined;
}
function paintLightbox() {
  const d = lbMessageDoc(), uid = window.netChatAuthUser?.uid, on = !!(d && d.data().stars?.[uid] === true);
  const star = document.getElementById("lbStarBtn"); star?.classList.toggle("on", on); star?.setAttribute("aria-pressed", String(on));
  const prev = document.getElementById("lbPrev"), next = document.getElementById("lbNext");
  if (prev) prev.hidden = currentFeedMedia.length < 2 || currentLightboxIndex <= 0;
  if (next) next.hidden = currentFeedMedia.length < 2 || currentLightboxIndex >= currentFeedMedia.length - 1;
  const isVideo = currentFeedMedia[currentLightboxIndex]?.resourceType === "video";
  const input = document.getElementById("lightboxReplyInput"); if (input) input.placeholder = "Reply";
  const lbMenu = document.getElementById("lbMenu"); if (lbMenu) lbMenu.hidden = true;
}
function closeLightboxAll(alsoFeed = true) {
  mediaLightboxModal.hidden = true; lightboxMediaContent.innerHTML = "";
  document.getElementById("lbMenu").hidden = true;
  if (alsoFeed && typeof mediaFeedModal !== "undefined") mediaFeedModal.hidden = true;
}
document.getElementById("lbStarBtn")?.addEventListener("click", async () => {
  const d = lbMessageDoc(), uid = window.netChatAuthUser?.uid; if (!d || !uid) return;
  const on = d.data().stars?.[uid] === true;
  try { await updateDoc(d.ref, { [`stars.${uid}`]: !on }); toast(on ? "Star removed" : "Message starred"); setTimeout(paintLightbox, 150); }
  catch (error) { console.error(error); toast("Could not save star."); }
});
document.getElementById("lbForwardBtn")?.addEventListener("click", () => {
  if (!currentFeedMessageId) return;
  if (window.NCMsg) window.NCMsg.openForward([currentFeedMessageId], { mediaIndex: lbRawIndex() });
  else toast("Forwarding is still loading. Try again in a moment.");
});
const lbMenuEl = document.getElementById("lbMenu"), lbMoreBtn = document.getElementById("lbMoreBtn");
lbMoreBtn?.addEventListener("click", (e) => { e.stopPropagation(); const open = lbMenuEl.hidden; lbMenuEl.hidden = !open; lbMoreBtn.setAttribute("aria-expanded", String(open)); });
document.addEventListener("click", (e) => { if (lbMenuEl && !lbMenuEl.hidden && !e.target.closest("#lbMenu, #lbMoreBtn")) { lbMenuEl.hidden = true; lbMoreBtn?.setAttribute("aria-expanded", "false"); } });
lbMenuEl?.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-lb]"); if (!b) return;
  lbMenuEl.hidden = true; lbMoreBtn?.setAttribute("aria-expanded", "false");
  const media = currentFeedMedia[currentLightboxIndex]; if (!media) return;
  const act = b.dataset.lb;
  if (act === "reply") { const raw = lbRawIndex(), id = currentFeedMessageId; closeLightboxAll(); startReplyTo(id, raw); }
  else if (act === "save") {
    const name = media.fileName || `netchat-${Date.now()}.${media.resourceType === "video" ? "mp4" : "jpg"}`;
    try {
      const res = await fetch(media.url); if (!res.ok) throw new Error(String(res.status));
      const blob = await res.blob(), url = URL.createObjectURL(blob), a = document.createElement("a");
      a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 2000); toast("Saved to your device");
    } catch (error) { console.warn("save failed, opening instead", error); window.open(media.url.replace("/upload/", "/upload/fl_attachment/"), "_blank", "noopener"); }
  } else if (act === "share") {
    try { if (navigator.share) await navigator.share({ title: "NetChat", url: media.url }); else { await navigator.clipboard.writeText(media.url); toast("Link copied"); } }
    catch (error) { if (error?.name !== "AbortError") toast("Could not share"); }
  } else if (act === "show") { const id = currentFeedMessageId, raw = lbRawIndex(); closeLightboxAll(); setTimeout(() => window.NCMsg?.jumpTo(id, { mediaIndex: raw ?? -1 }), 150); }
});
document.querySelectorAll("#mediaLightboxModal .lb-react[data-emoji]").forEach((btn) => btn.addEventListener("click", () => {
  if (!currentFeedMessageId) return; toggleMessageReaction(currentFeedMessageId, btn.dataset.emoji); btn.classList.add("pop"); setTimeout(() => btn.classList.remove("pop"), 350);
}));
document.getElementById("lbMoreEmoji")?.addEventListener("click", () => { if (typeof window.netChatPickEmoji === "function") window.netChatPickEmoji((emoji) => { if (emoji && currentFeedMessageId) toggleMessageReaction(currentFeedMessageId, emoji); }); });
document.getElementById("lbEmojiBtn")?.addEventListener("click", () => { if (typeof window.netChatPickEmoji === "function") window.netChatPickEmoji((emoji) => { const i = document.getElementById("lightboxReplyInput"); if (i && emoji) { i.value += emoji; i.focus(); } }); });
document.getElementById("lbPrev")?.addEventListener("click", () => openLightbox(currentLightboxIndex - 1));
document.getElementById("lbNext")?.addEventListener("click", () => openLightbox(currentLightboxIndex + 1));
document.addEventListener("keydown", (e) => {
  if (mediaLightboxModal?.hidden) return;
  if (e.key === "ArrowLeft") openLightbox(currentLightboxIndex - 1);
  else if (e.key === "ArrowRight") openLightbox(currentLightboxIndex + 1);
  else if (e.key === "Escape" && !document.querySelector(".nxm-overlay, .clippardy-keyboard-panel:not([hidden])")) { mediaLightboxModal.hidden = true; lightboxMediaContent.innerHTML = ""; }
});

closeLightboxBtn?.addEventListener("click", () => {
  mediaLightboxModal.hidden = true;
  lightboxMediaContent.innerHTML = "";
});


// ------------------------------------------------------------
// 4. TOUCH SWIPE LOGIC FOR LIGHTBOX (LEFT / RIGHT)
// ------------------------------------------------------------
let lightboxStartX = 0;
let lightboxEndX = 0;

lightboxMediaContent?.addEventListener("touchstart", (e) => {
  lightboxStartX = e.touches[0].clientX;
});

lightboxMediaContent?.addEventListener("touchend", (e) => {
  lightboxEndX = e.changedTouches[0].clientX;
  const diffX = lightboxEndX - lightboxStartX;

  // Swipe threshold
  if (Math.abs(diffX) > 50) {
    if (diffX < 0 && currentLightboxIndex < currentFeedMedia.length - 1) {
      // Swipe Left → Next Media
      openLightbox(currentLightboxIndex + 1);
    } else if (diffX > 0 && currentLightboxIndex > 0) {
      // Swipe Right → Previous Media
      openLightbox(currentLightboxIndex - 1);
    }
  }
});


// ------------------------------------------------------------
// 5. ATTACH CLICK LISTENER TO CHAT BUBBLE GRIDS
// ------------------------------------------------------------
// Call this inside `listenToConversationMessages` or delegate dynamically:
document.getElementById("chatMessagesBody")?.addEventListener("click", (e) => {
  const grid = e.target.closest(".chat-media-grid");
  if (!grid) return;

  const msgRow = grid.closest(".msg-row");
  if (!msgRow) return;

  const messageId = msgRow.dataset.messageId;
  
  // Find current message document data from snapshot
  const messageDoc = window.currentChatSnapshotDocs?.find(doc => doc.id === messageId);
  if (!messageDoc) return;

  const messageData = messageDoc.data({ serverTimestamps: "estimate" });
  const isOutgoing = messageData.senderId === window.netChatAuthUser.uid;
  const senderName = isOutgoing
    ? "You"
    : (senderProfileCache.get(messageData.senderId)?.userFullname || activeTargetUser?.userFullname || "NetChat User");
  const visualMedia = (messageData.media || []).filter((media) => media.resourceType === "image" || media.resourceType === "video" || (!media.resourceType && media.url));
  if (!visualMedia.length) return;
  if (e.target.closest(".nxc-download")) return;                       // the "download this photo" button of held media handles itself
  const tapped = Number(e.target.closest(".chat-media-container")?.dataset.mediaIndex || 0);
  if (!e.target.closest(".chat-media-container")) return;
  if (e.target.closest(".chat-media-container").querySelector(".media-overflow-overlay")) {   // "+N": show the whole set
    openMediaFeed(visualMedia, senderName, messageId);
    return;
  }
  openMediaViewer(visualMedia, tapped, senderName, messageId);
});


/* ============================================================
   NETCHAT UPGRADE PATCH — message actions, reactions,
   chat tools, global wiring
   ============================================================ */
/* ---- reply to a specific message / attachment ---- */
function paintReplyPreview() {
  const rp = document.getElementById("replyPreview"), rt = document.getElementById("replyPreviewText");
  if (!rp || !rt) return;
  if (!replyingToMessage) { rp.style.display = "none"; rp.querySelector(".reply-preview-thumb")?.remove(); return; }
  const info = replyingToMessage.full && window.NCMsg ? window.NCMsg.composerPreview(replyingToMessage.full) : { name: replyingToMessage.senderName || "NetChat user", html: escapeHTML(replyingToMessage.text || "Message"), thumb: "", label: "" };
  const small = rp.querySelector(".reply-preview-content small"); if (small) small.textContent = `Replying to ${info.name}${info.label && info.label !== "Message" ? ` · ${info.label}` : ""}`;
  rt.innerHTML = info.html;
  rp.querySelector(".reply-preview-thumb")?.remove();
  if (info.thumb) { const img = document.createElement("img"); img.className = "reply-preview-thumb"; img.alt = ""; img.src = info.thumb; img.onerror = () => img.remove(); rp.querySelector(".reply-preview-content")?.after(img); }
  rp.style.display = "flex";
}
function startReplyTo(messageId, mediaIndex) {
  const d = (window.currentChatSnapshotDocs || []).find((x) => x.id === messageId); if (!d) return;
  const data = d.data(); if (data.deleted || data.type === "system") return;
  const full = window.NCMsg?.replyFor(messageId, mediaIndex) || null;
  const isOut = data.senderId === window.netChatAuthUser?.uid;
  replyingToMessage = { id: messageId, text: (data.text || data.poll?.question || "Media message").slice(0, 200), senderId: data.senderId, senderName: full?.senderName || (isOut ? (window.netChatUserData?.userFullname || "You") : (senderProfileCache.get(data.senderId)?.userFullname || activeTargetUser?.userFullname || "NetChat User")), full };
  paintReplyPreview();
  setTimeout(() => messageInput?.focus(), 50);
}
window.netChatStartReply = startReplyTo;
document.getElementById("chatMessagesBody")?.addEventListener("click", (event) => {
  const badge = event.target.closest(".nxr-badge[data-react-open]");
  if (badge) { event.stopPropagation(); const row = badge.closest(".msg-row"); if (row) window.NCMsg?.openReactionDetails(row.dataset.messageId, badge.dataset.reactOpen); return; }
  const quote = event.target.closest(".nxq[data-reply-to]");
  if (quote) {
    event.stopPropagation();
    const id = quote.dataset.replyTo, mi = Number(quote.dataset.replyMedia);
    const thumb = event.target.closest(".nxq-thumb");
    if (!id) return;
    if (quote.dataset.replyState === "deleted") return toast("The original message was deleted.");
    if (quote.dataset.replyState === "unavailable") return toast("The original message is no longer available.");
    window.NCMsg?.jumpTo(id, { mediaIndex: mi, openMedia: !!thumb && mi >= 0 });
  }
}, true);
document.getElementById("chatMessagesBody")?.addEventListener("keydown", (event) => {
  if ((event.key === "Enter" || event.key === " ") && event.target.matches?.(".nxq")) { event.preventDefault(); event.target.click(); }
});

let currentActionMessageId = null;
let msgActionBackdrop = null;
let msgActionSheet = null;
let nxReactionBar = null;
let messageIdForReaction = null;

function ensureMsgActionSheet() {
  if (msgActionBackdrop) return;
  msgActionBackdrop = document.createElement("div");
  msgActionBackdrop.style.cssText = "position:fixed;inset:0;background:rgba(4,7,12,.62);backdrop-filter:blur(3px);z-index:12000;display:none;align-items:center;justify-content:center;padding:24px;";
  msgActionSheet = document.createElement("div");
  msgActionSheet.style.cssText = "width:100%;max-width:320px;background:rgba(16,21,33,.97);border:1px solid rgba(255,255,255,.08);border-radius:22px;padding:10px;display:flex;flex-direction:column;gap:2px;box-shadow:0 24px 70px rgba(0,0,0,.6);";
  msgActionSheet.className = "nxm-actions";
  msgActionBackdrop.appendChild(msgActionSheet);
  msgActionBackdrop.addEventListener("click", (e) => { if (e.target === msgActionBackdrop) closeMessageActions(); });
  document.body.appendChild(msgActionBackdrop);
}

function msgActionButton(label, iconName, danger, onClick) {
  const btn = document.createElement("button");
  btn.style.cssText = "display:flex;align-items:center;gap:12px;width:100%;padding:13px 14px;border:none;border-radius:14px;background:transparent;font-size:14px;font-weight:600;cursor:pointer;text-align:left;color:" + (danger ? "#fb7185" : "#f8fafc") + ";";
  btn.innerHTML = `<span class="material-symbols-outlined" style="font-size:20px;color:${danger ? "#fb7185" : "#00e5ff"}">${iconName}</span>${label}`;
  btn.addEventListener("mouseenter", () => { btn.style.background = danger ? "rgba(244,63,94,.1)" : "rgba(255,255,255,.05)"; });
  btn.addEventListener("mouseleave", () => { btn.style.background = "transparent"; });
  btn.addEventListener("click", onClick);
  return btn;
}

function openMessageActions(messageId, x, y, mediaIndex) {
  const docs = window.currentChatSnapshotDocs || [];
  const messageDoc = docs.find((d) => d.id === messageId);
  if (!messageDoc) return;
  const messageData = messageDoc.data({ serverTimestamps: "estimate" });
  if (messageData.deleted || messageData.type === "system") return;
  currentActionMessageId = messageId;
  ensureMsgActionSheet();
  const myUid = window.netChatAuthUser?.uid;
  const isOutgoing = messageData.senderId === myUid;
  msgActionSheet.innerHTML = "";
  const NC = window.NCMsg;
  const group = (label) => { const h = document.createElement("div"); h.className = "nxm-actions-label"; h.textContent = label; msgActionSheet.appendChild(h); };
  const divider = () => { const h = document.createElement("div"); h.className = "nxm-actions-div"; msgActionSheet.appendChild(h); };
  const sub = Number.isInteger(mediaIndex) && messageData.media?.[mediaIndex] ? ` (${(NC?.core.KIND_LABEL[NC.core.mediaKind(messageData.media[mediaIndex])] || "item").toLowerCase()})` : "";

  // React: quick row + "+" opens the existing emoji picker
  if (NC) { const row = document.createElement("div"); row.className = "nxr-menu-row"; row.innerHTML = NC.reactionBarHTML(messageId); NC.wireReactionBar(row, messageId, closeMessageActions); msgActionSheet.appendChild(row); }

  msgActionSheet.appendChild(msgActionButton("Reply" + sub, "reply", false, () => { closeMessageActions(); startReplyTo(messageId, mediaIndex); }));
  if (NC?.canForward(messageData)) msgActionSheet.appendChild(msgActionButton("Forward", "forward", false, () => { closeMessageActions(); NC.openForward([messageId]); }));
  if (messageData.text) {
    msgActionSheet.appendChild(msgActionButton("Copy text", "content_copy", false, async () => {
      closeMessageActions();
      try { await navigator.clipboard.writeText(messageData.text); toast("Copied to clipboard"); } catch { toast("Couldn't copy"); }
    }));
  }
  if (NC?.canEdit(messageData)) msgActionSheet.appendChild(msgActionButton("Edit", "edit", false, () => { closeMessageActions(); NC.openEditor(messageId); }));
  if (NC?.canForward(messageData)) msgActionSheet.appendChild(msgActionButton("Select messages", "checklist", false, () => { closeMessageActions(); NC.startSelection(messageId); }));

  divider();
  if (window.netChatPinActions) {
    const pinAct = window.netChatPinActions(messageId, messageData);
    if (pinAct) msgActionSheet.appendChild(msgActionButton(pinAct.label, pinAct.icon, false, () => { closeMessageActions(); pinAct.run(); }));
  }
  if (messageData.text && !isOutgoing) {
    msgActionSheet.appendChild(msgActionButton("Translate", "translate", false, () => { closeMessageActions(); window.netChatTranslate?.(messageId, messageData.text); }));
  }
  const isStarredByMe = messageData.stars?.[myUid] === true || (Array.isArray(messageData.starredBy) && messageData.starredBy.includes(myUid));
  msgActionSheet.appendChild(msgActionButton(isStarredByMe ? "Remove star" : "Star message", "star", false, async () => {
    closeMessageActions();
    try { await updateDoc(messageDoc.ref, { [`stars.${myUid}`]: !isStarredByMe }); toast(isStarredByMe ? "Star removed" : "Message starred"); }
    catch (error) { console.error(error); toast("Could not save star. Check Firestore rules."); }
  }));

  divider();
  if (isOutgoing) {
    msgActionSheet.appendChild(msgActionButton("Delete for everyone", "delete", true, () => { closeMessageActions(); deleteMessageForEveryone(messageDoc.ref); }));
  }
  msgActionSheet.appendChild(msgActionButton("Delete for me", "delete_sweep", true, () => { closeMessageActions(); deleteMessageForMe(messageDoc.ref, messageId); }));

  msgActionBackdrop.style.display = "flex";
}

function closeMessageActions() {
  if (msgActionBackdrop) msgActionBackdrop.style.display = "none";
  currentActionMessageId = null;
}

async function deleteMessageForEveryone(messageRef) {
  try {
    const chatRef = messageRef.parent.parent;
    await updateDoc(messageRef, { deleted: true, text: "", media: [], reactions: {} });
    toast("Message deleted for everyone");
    // The chat list keeps its own copy of the newest message's text: replace it, or the deleted words stay visible.
    try {
      const chat = await getDoc(chatRef);
      if (chat.exists() && chat.data().lastMessageId === messageRef.id) await updateDoc(chatRef, { lastMessage: "This message was deleted" });
    } catch (error) { console.warn("Chat preview could not be updated:", error); }
  } catch (error) {
    console.error("Delete failed:", error);
    toast("Could not delete message");
  }
}

async function deleteMessageForMe(messageRef, messageId) {
  try {
    const uid = window.netChatAuthUser?.uid;
    if (!uid) throw new Error("You must be signed in");
    await updateDoc(messageRef, { hiddenFor: arrayUnion(uid) });
    if (activeConversationId) {
      const convRef = doc(window.netChatDB, "chats", activeConversationId);
      const convSnap = await getDoc(convRef);
      if (convSnap.exists() && convSnap.data().lastMessageId === messageId) {
        await updateDoc(convRef, { [`hiddenLastMessageFor.${uid}`]: messageId });
      }
    }
    toast("Message deleted for you");
  } catch (error) {
    console.error("Delete for me failed:", error);
    toast("Could not delete for you. Check Firestore rules.");
  }
}

function showNxReactionBar(messageId, x, y) {
  if (!nxReactionBar) {
    nxReactionBar = document.createElement("div");
    nxReactionBar.style.cssText = "position:fixed;z-index:3500;display:none;background:#233138;border-radius:30px;padding:6px 10px;gap:2px;box-shadow:0 4px 14px rgba(0,0,0,.5);";
    ["👍", "❤️", "😂", "😮", "😢", "🙏", "👏"].forEach((emoji) => {
      const b = document.createElement("button");
      b.textContent = emoji;
      b.style.cssText = "background:none;border:none;font-size:23px;cursor:pointer;padding:4px;transition:transform .1s;";
      b.addEventListener("mouseenter", () => { b.style.transform = "scale(1.25)"; });
      b.addEventListener("mouseleave", () => { b.style.transform = "none"; });
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        toggleMessageReaction(messageIdForReaction, emoji);
        hideNxReactionBar();
      });
      nxReactionBar.appendChild(b);
    });
    document.body.appendChild(nxReactionBar);
  }
  messageIdForReaction = messageId;
  const barWidth = 300;
  nxReactionBar.style.left = Math.min(window.innerWidth - barWidth - 10, Math.max(10, (x || window.innerWidth / 2) - barWidth / 2)) + "px";
  nxReactionBar.style.top = Math.max(70, (y || window.innerHeight / 2) - 70) + "px";
  nxReactionBar.style.display = "flex";
  setTimeout(() => document.addEventListener("click", nxReactionOutside, { once: true }), 20);
}

function nxReactionOutside(e) {
  if (nxReactionBar && nxReactionBar.contains(e.target)) {
    setTimeout(() => document.addEventListener("click", nxReactionOutside, { once: true }), 20);
  } else {
    hideNxReactionBar();
  }
}

function hideNxReactionBar() {
  if (nxReactionBar) nxReactionBar.style.display = "none";
  messageIdForReaction = null;
}

async function toggleMessageReaction(messageId, emoji) {
  if (!messageId || !emoji) return;
  if (window.NCMsg) return window.NCMsg.react(messageId, emoji);   // one reaction per user: same emoji removes, another replaces
  toast("Reactions are still loading. Try again in a moment.");
}

/* ---- chat dropdown tools (clear chat, search, media, etc.) ---- */
/* The chat dropdown has two panes (#mainMenuView / #moreMenuView). resetMenuView() restores the main pane.
   It was called in ~13 places but never defined, which threw "ReferenceError: resetMenuView is not defined"
   (e.g. in "Delete group for everyone") and left an unhandled promise rejection. */
/* Clickable links. Works on the RAW text: every non-link piece is HTML-escaped, and an <a> is only produced for a URL
   that parses as http: or https:, so message text can never inject HTML, javascript:, data: or other schemes. */
const MSG_URL_RE = /(?<![@\w.\/-])((?:https?:\/\/|www\.)[^\s<>"'`]+|(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:com|net|org|io|co|app|dev|me|ng|uk|us|info|xyz|ly|tv|gg|edu|gov|ai|in|za|gh|ke)\b(?:[\/?#][^\s<>"'`]*)?)/gi;
function linkifyMessageText(text) {
  const raw = String(text ?? ""); let out = "", last = 0, m;
  MSG_URL_RE.lastIndex = 0;
  while ((m = MSG_URL_RE.exec(raw))) {
    let url = m[1], trail = "";
    const t = url.match(/[.,;:!?)\]}'"]+$/); if (t) { trail = t[0]; url = url.slice(0, -trail.length); }
    if (url.includes("(") === false && trail.startsWith(")") === false) { /* keep trailing punctuation outside */ }
    let href = ""; try { const u = new URL(/^https?:\/\//i.test(url) ? url : "https://" + url); if (u.protocol === "http:" || u.protocol === "https:") href = u.href; } catch {}
    out += escapeHTML(raw.slice(last, m.index));
    out += href ? `<a class="msg-link" href="${escapeHTML(href)}" target="_blank" rel="noopener noreferrer nofollow ugc">${escapeHTML(url)}</a>` : escapeHTML(url);
    out += escapeHTML(trail); last = m.index + m[0].length;
  }
  return out + escapeHTML(raw.slice(last));
}
window.netChatLinkify = linkifyMessageText;

function resetMenuView() {
  document.getElementById("mainMenuView")?.classList.remove("hidden");
  document.getElementById("moreMenuView")?.classList.add("hidden");
}
const moreMenuViewForGroup = document.getElementById("moreMenuView");
if (moreMenuViewForGroup && !document.getElementById("deleteGroupMenuItem")) {
  const groupDeleteItem = document.createElement("li");
  groupDeleteItem.className = "menu-item danger";
  groupDeleteItem.id = "deleteGroupMenuItem";
  groupDeleteItem.innerHTML = '<span class="material-symbols-outlined">delete_forever</span> Delete group for everyone';
  moreMenuViewForGroup.appendChild(groupDeleteItem);
}
document.getElementById("deleteGroupMenuItem")?.addEventListener("click", async () => {
  chatDropdown.classList.remove("active");
  resetMenuView();
  const uid = window.netChatAuthUser?.uid;
  if (!activeConversationId || !activeTargetUser?.isGroup || !uid) {
    toast("Open a group chat to use this action");
    return;
  }
  if (activeTargetUser.createdBy !== uid) {
    toast("Only the group creator can delete this group");
    return;
  }
  if (!confirm("Delete this group for everyone? The group will disappear from all participants' chat lists.")) return;
  try {
    await updateDoc(doc(window.netChatDB, "chats", activeConversationId), {
      groupDeleted: true,
      deletedAt: serverTimestamp()
    });
    if (messagesUnsubscribe) { messagesUnsubscribe(); messagesUnsubscribe = null; }
    activeConversationId = null;
    activeTargetUser = null;
    const chatScreen = document.getElementById("chatScreen");
    if (chatScreen) chatScreen.style.display = "none";
    chatDropdown.classList.remove("active"); resetMenuView();
    toast("Group deleted for everyone");
  } catch (error) {
    console.error("Delete group failed:", error);
    toast(error && error.code === "unavailable" ? "Unable to connect. Please check your internet connection and try again." : "The group could not be deleted right now. Please try again.");
  }
});
document.querySelectorAll("#chatDropdown .menu-item").forEach((item) => {
  const label = (item.textContent || "").replace(/\s+/g, " ").trim();

  if (label.startsWith("Clear chat")) {
    item.addEventListener("click", async () => {
      chatDropdown.classList.remove("active");
      resetMenuView();
      if (!activeConversationId || !window.netChatAuthUser) return;
      if (!confirm("Clear all messages from your view? Other participants will still see their messages.")) return;
      try {
        const uid = window.netChatAuthUser.uid;
        const messagesRef = collection(window.netChatDB, "chats", activeConversationId, "messages");
        const snap = await getDocs(messagesRef);
        const docs = snap.docs;
        for (let offset = 0; offset < docs.length; offset += 450) {
          const batch = writeBatch(window.netChatDB);
          docs.slice(offset, offset + 450).forEach((d) => batch.update(d.ref, { hiddenFor: arrayUnion(uid) }));
          await batch.commit();
        }
        await updateDoc(doc(window.netChatDB, "chats", activeConversationId), {
          [`clearedFor.${uid}`]: serverTimestamp(),
          [`unreadCount.${uid}`]: 0
        });
        if (messagesUnsubscribe) listenToConversationMessages(activeConversationId);
        toast("Chat cleared for you");
      } catch (error) {
        console.error("Clear chat failed:", error);
        toast("Could not clear chat. Check Firestore rules.");
      }
    });
  }

  if (label.startsWith("Search")) {
    item.addEventListener("click", () => {
      chatDropdown.classList.remove("active");
      resetMenuView();
      if (window.NFSearch) return;   // Advanced Message Search handles this menu item
      const term = prompt("Search messages in this chat:")?.trim().toLowerCase();
      if (!term) return;
      const match = (window.currentChatSnapshotDocs || []).find((d) => String(d.data().text || d.data().poll?.question || "").toLowerCase().includes(term));
      if (!match) return toast("No matching message found");
      const row = document.querySelector(`#chatMessagesBody [data-message-id="${CSS.escape(match.id)}"]`);
      row?.scrollIntoView({ behavior: "smooth", block: "center" });
      row?.classList.add("reply-highlight");
      setTimeout(() => row?.classList.remove("reply-highlight"), 1800);
    });
  }

  if (label.startsWith("Media, links")) {
    item.addEventListener("click", () => {
      chatDropdown.classList.remove("active"); resetMenuView();
      const messageDocs = window.currentChatSnapshotDocs || [];
      const media = []; const documents = []; const links = [];
      const urlPattern = /https?:\/\/[^\s<>()]+/gi;
      messageDocs.forEach((messageDoc) => {
        const data = messageDoc.data();
        (data.media || []).forEach((file) => {
          if (!file?.url) return;
          const type = file.resourceType || "image";
          if (["image", "video"].includes(type)) media.push(file);
          else documents.push(file);
        });
        (String(data.text || "").match(urlPattern) || []).forEach(url => links.push({ url, text: String(data.text || "").slice(0, 100) }));
      });
      const choice = prompt(`Shared items in this chat:\n1 = Photos and videos (${media.length})\n2 = Links (${links.length})\n3 = Documents and audio (${documents.length})`, "1");
      if (choice === null) return;
      if (choice === "1") { if (!media.length) return toast("No photos or videos in this chat yet"); openMediaFeed(media, activeTargetUser?.userFullname || "Media"); return; }
      if (choice === "2") {
        if (!links.length) return toast("No links in this chat yet");
        const selected = prompt(links.map((link, index) => `${index + 1}. ${link.url}`).join("\n") + "\n\nEnter a link number to open it:");
        const index = Number(selected) - 1; if (selected === null) return;
        if (!Number.isInteger(index) || !links[index]) return toast("Choose a valid link number");
        window.open(links[index].url, "_blank", "noopener,noreferrer"); return;
      }
      if (choice === "3") {
        if (!documents.length) return toast("No documents or audio in this chat yet");
        const selected = prompt(documents.map((file, index) => `${index + 1}. ${file.fileName || file.name || file.resourceType || "Attachment"}`).join("\n") + "\n\nEnter an item number to open it:");
        const index = Number(selected) - 1; if (selected === null) return;
        if (!Number.isInteger(index) || !documents[index]) return toast("Choose a valid item number");
        window.open(documents[index].url, "_blank", "noopener,noreferrer"); return;
      }
      toast("Choose 1, 2, or 3");
    });
  }

  if (label.startsWith("Mute notifications")) {
    item.addEventListener("click", async () => {
      chatDropdown.classList.remove("active"); resetMenuView();
      if (!activeConversationId || !window.netChatAuthUser) return toast("Open a chat first");
      const uid = window.netChatAuthUser.uid;
      const chatRef = doc(window.netChatDB, "chats", activeConversationId);
      try {
        const snap = await getDoc(chatRef);
        if (!snap.exists()) return toast("This conversation is not available");
        const data = snap.data();
        const muted = isChatMutedForUser(data, uid);
        if (muted) {
          await updateDoc(chatRef, { mutedBy: arrayRemove(uid), [`muteUntil.${uid}`]: deleteField() });
          if (activeChatData) { activeChatData.mutedBy = (activeChatData.mutedBy || []).filter(id => id !== uid); if (activeChatData.muteUntil) delete activeChatData.muteUntil[uid]; }
          toast("Notifications unmuted for this chat");
          return;
        }
        const choice = prompt("Mute notifications for how long?\n1 = 1 hour\n2 = 8 hours\n3 = 1 week\n4 = Always", "2");
        if (choice === null) return;
        const durations = { "1": 3600000, "2": 8 * 3600000, "3": 7 * 86400000, "4": null };
        if (!(choice in durations)) return toast("Choose 1, 2, 3, or 4");
        const until = durations[choice] === null ? null : new Date(Date.now() + durations[choice]);
        await updateDoc(chatRef, { mutedBy: arrayUnion(uid), [`muteUntil.${uid}`]: until });
        if (activeChatData) { activeChatData.mutedBy = [...new Set([...(activeChatData.mutedBy || []), uid])]; activeChatData.muteUntil = { ...(activeChatData.muteUntil || {}), [uid]: until }; }
        toast(choice === "4" ? "Chat muted until you unmute it" : `Chat muted for ${choice === "1" ? "1 hour" : choice === "2" ? "8 hours" : "1 week"}`);
      } catch (error) { console.error("Mute preference save failed:", error); toast("Could not save notification setting"); }
    });
  }

  // Per-conversation Chat Theme system
  const CHAT_THEMES = [
    { id:"ocean", name:"Ocean Glow", style:"Deep indigo", wall:"#071923", pattern:"radial-gradient(rgba(0,229,255,.10) 1px,transparent 1px)", incoming:"rgba(17,43,55,.88)", out1:"#4338CA", out2:"#6366F1", border:"rgba(129,140,248,.38)", shape:"round", fx:"" },
    { id:"sunset", name:"Sunset", style:"Pink + orange", wall:"#211018", pattern:"radial-gradient(rgba(255,125,170,.11) 1px,transparent 1px)", incoming:"rgba(64,31,49,.90)", out1:"#ff5f8f", out2:"#ff8a3d", border:"rgba(255,120,150,.30)", shape:"round", fx:"" },
    { id:"aurora", name:"Aurora", style:"Purple + mint", wall:"#100d24", pattern:"radial-gradient(rgba(157,78,221,.13) 1px,transparent 1px)", incoming:"rgba(39,30,67,.90)", out1:"#9d4edd", out2:"#2dd4bf", border:"rgba(157,78,221,.32)", shape:"pill", fx:"neon" },
    { id:"forest", name:"Forest", style:"Emerald calm", wall:"#081b16", pattern:"radial-gradient(rgba(52,211,153,.10) 1px,transparent 1px)", incoming:"rgba(19,55,43,.90)", out1:"#10b981", out2:"#047857", border:"rgba(52,211,153,.30)", shape:"round", fx:"" },
    { id:"rose", name:"Rose", style:"Soft pink", wall:"#211016", pattern:"radial-gradient(rgba(244,114,182,.10) 1px,transparent 1px)", incoming:"rgba(65,31,48,.90)", out1:"#f472b6", out2:"#db2777", border:"rgba(244,114,182,.28)", shape:"pill", fx:"" },
    { id:"gold", name:"Golden Hour", style:"Amber warmth", wall:"#21190a", pattern:"radial-gradient(rgba(251,191,36,.11) 1px,transparent 1px)", incoming:"rgba(62,48,20,.92)", out1:"#fbbf24", out2:"#d97706", border:"rgba(251,191,36,.30)", shape:"round", fx:"" },
    { id:"ice", name:"Ice", style:"Clean blue", wall:"#081722", pattern:"radial-gradient(rgba(125,211,252,.12) 1px,transparent 1px)", incoming:"rgba(25,48,64,.92)", out1:"#38bdf8", out2:"#2563eb", border:"rgba(125,211,252,.28)", shape:"sharp", fx:"glass" },
    { id:"lavender", name:"Lavender", style:"Dreamy violet", wall:"#171022", pattern:"radial-gradient(rgba(196,181,253,.10) 1px,transparent 1px)", incoming:"rgba(49,35,72,.90)", out1:"#c084fc", out2:"#7c3aed", border:"rgba(196,181,253,.28)", shape:"pill", fx:"glass" },
    { id:"cherry", name:"Cherry", style:"Bold red", wall:"#200a0f", pattern:"radial-gradient(rgba(248,113,113,.10) 1px,transparent 1px)", incoming:"rgba(67,27,34,.90)", out1:"#ef4444", out2:"#be123c", border:"rgba(248,113,113,.28)", shape:"sharp", fx:"neon" },
    { id:"midnight", name:"Midnight", style:"Deep neon", wall:"#050912", pattern:"radial-gradient(rgba(0,240,255,.07) 1px,transparent 1px)", incoming:"rgba(20,28,44,.94)", out1:"#00f0ff", out2:"#2563eb", border:"rgba(0,240,255,.32)", shape:"sharp", fx:"neon" },
    { id:"glass", name:"Crystal Glass", style:"Frosted bubbles", wall:"#0d1420", pattern:"linear-gradient(135deg,rgba(255,255,255,.04) 25%,transparent 25%,transparent 50%,rgba(255,255,255,.04) 50%,rgba(255,255,255,.04) 75%,transparent 75%)", incoming:"rgba(255,255,255,.08)", out1:"rgba(0,229,255,.78)", out2:"rgba(124,58,237,.78)", border:"rgba(255,255,255,.20)", shape:"round", fx:"glass" },
    { id:"paper", name:"Paper", style:"Warm minimal", wall:"#1b1915", pattern:"linear-gradient(rgba(255,255,255,.025) 1px,transparent 1px)", incoming:"rgba(66,61,52,.92)", out1:"#d97706", out2:"#b45309", border:"rgba(251,191,36,.22)", shape:"sharp", fx:"paper" }
  ];

  const chatThemeStore = {
    key(conversationId) { return `netchat:chat-theme:${conversationId}`; },
    get(conversationId) { try { return localStorage.getItem(this.key(conversationId)) || "ocean"; } catch { return "ocean"; } },
    set(conversationId, themeId) { try { localStorage.setItem(this.key(conversationId), themeId); } catch {} }
  };
  function getChatTheme(id) { return CHAT_THEMES.find(t => t.id === id) || CHAT_THEMES[0]; }
  function applyChatTheme(conversationId, themeId = chatThemeStore.get(conversationId)) {
    const body = document.getElementById("chatMessagesBody");
    if (!body) return;
    const t = getChatTheme(themeId);
    body.classList.add("nc-chat-themed");
    [...body.classList].filter(c => /^theme-(round|sharp|pill|glass|neon|paper)$/.test(c)).forEach(c => body.classList.remove(c));
    body.classList.add(`theme-${t.shape}`); if (t.fx) body.classList.add(`theme-${t.fx}`);
    body.style.setProperty("--theme-wall", t.wall); body.style.setProperty("--theme-pattern", t.pattern);
    body.style.setProperty("--theme-in", t.incoming); body.style.setProperty("--theme-out1", t.out1); body.style.setProperty("--theme-out2", t.out2); body.style.setProperty("--theme-border", t.border);
  }
  function openChatThemePicker() {
    const modal = document.getElementById("chatThemeModal");
    const grid = document.getElementById("chatThemeGrid");
    if (!modal || !grid || !activeConversationId) return toast("Open a chat first");
    const current = chatThemeStore.get(activeConversationId);
    grid.innerHTML = CHAT_THEMES.map(t => `<button type="button" class="nc-theme-card ${t.id === current ? "active" : ""}" data-chat-theme="${t.id}"><div class="nc-theme-thumb" style="--thumb-wall:${t.wall};--thumb-pattern:${t.pattern};--thumb-in:${t.incoming};--thumb-out1:${t.out1};--thumb-out2:${t.out2};"><i></i><i></i><i></i><span class="nc-theme-check"><span class="material-symbols-outlined">check</span></span></div><span class="nc-theme-name">${escapeHTML(t.name)}</span><span class="nc-theme-style">${escapeHTML(t.style)}</span></button>`).join("");
    const preview = document.getElementById("chatThemePreview");
    const paintPreview = (id) => { const t = getChatTheme(id); preview.style.setProperty("--theme-wall",t.wall); preview.style.setProperty("--theme-pattern",t.pattern); preview.style.setProperty("--theme-in",t.incoming); preview.style.setProperty("--theme-out1",t.out1); preview.style.setProperty("--theme-out2",t.out2); preview.style.setProperty("--theme-border",t.border); preview.className=`nc-theme-preview theme-${t.shape} ${t.fx ? `theme-${t.fx}` : ""}`; };
    paintPreview(current);
    grid.querySelectorAll("[data-chat-theme]").forEach(card => card.addEventListener("click", () => {
      const id = card.dataset.chatTheme; chatThemeStore.set(activeConversationId, id); applyChatTheme(activeConversationId, id); grid.querySelectorAll(".nc-theme-card").forEach(c => c.classList.toggle("active", c === card)); paintPreview(id); toast(`${getChatTheme(id).name} applied to this chat`);
    }));
    const resetThemeButton = document.getElementById("resetChatThemeBtn");
    if (resetThemeButton) resetThemeButton.onclick = () => { chatThemeStore.set(activeConversationId, "ocean"); applyChatTheme(activeConversationId, "ocean"); openChatThemePicker(); };
    modal.hidden = false; modal.setAttribute("aria-hidden", "false");
  }
  function closeChatThemePicker() { const modal = document.getElementById("chatThemeModal"); if (!modal) return; modal.hidden = true; modal.setAttribute("aria-hidden","true"); }
  document.addEventListener("click", e => { if (e.target.closest("[data-close-chat-theme]")) closeChatThemePicker(); if (e.target.closest("#chatThemeModal .nc-theme-close")) closeChatThemePicker(); });
  document.addEventListener("keydown", e => { if (e.key === "Escape") closeChatThemePicker(); });
  window.netChatOpenChatThemePicker = openChatThemePicker;

  if (label.startsWith("Chat theme")) {
    item.addEventListener("click", () => {
      chatDropdown.classList.remove("active");
      resetMenuView();
      window.netChatOpenChatThemePicker?.();
    });
  }
  if (label.startsWith("New group")) {
    item.addEventListener("click", () => { chatDropdown.classList.remove("active"); resetMenuView(); window.netChatOpenFeature?.("newGroup"); });
  }
  if (label.startsWith("Report")) {
    item.addEventListener("click", async () => {
      chatDropdown.classList.remove("active"); resetMenuView();
      const user = window.netChatAuthUser;
      const reportTargetUid = activeTargetUser?.uid || (activeTargetUser?.isGroup ? activeConversationId : null);
      if (!user || !reportTargetUid) return toast("Open a chat before reporting");
      const reportIsGroup = activeTargetUser.isGroup === true || activeTargetUser.type === "group";
      const reason = prompt(reportIsGroup ? "Why are you reporting this group? (Optional)" : "Why are you reporting this contact? (Optional)", "Spam or abuse");
      if (reason === null) return;
      try {
        const report = { reporterUid: user.uid, targetUid: reportTargetUid, targetType: reportIsGroup ? "group" : "user", targetName: activeTargetUser.userFullname || "NetChat User", reason: String(reason || "").trim().slice(0, 1000), conversationId: activeConversationId || null, createdAt: serverTimestamp(), status: "submitted" };
        const reportCtx = { f: { getDocs, query, collection, orderBy, limit, writeBatch, doc, serverTimestamp }, d: window.netChatDB, u: user, id: activeConversationId };
        if (window.netChatSubmitReportWithEvidence && activeConversationId) {
          await window.netChatSubmitReportWithEvidence(reportCtx, { targetUid: report.targetUid, targetType: report.targetType, targetName: report.targetName, reason: report.reason || "Other", description: "" });
        } else {
          await addDoc(collection(window.netChatDB, "reports"), report);
          await addDoc(collection(window.netChatDB, "user", user.uid, "reports"), { ...report, reportRef: "reports" });
        }
        toast("Report submitted successfully");
      } catch (error) { console.error("Report submission failed:", error); toast("Your report could not be submitted right now. Please try again later."); }
    });
  }
  if (label.startsWith("Block")) {
    item.addEventListener("click", async () => {
      chatDropdown.classList.remove("active"); resetMenuView();
      const user = window.netChatAuthUser;
      const blockedUid = activeTargetUser?.theNewCreatedUser || activeTargetUser?.uid;
      const blockTargetIsGroup = activeTargetUser?.isGroup === true || activeTargetUser?.type === "group";
      if (!user || !blockedUid || blockTargetIsGroup) return toast("Open an individual contact chat first");
      const shouldBlock = confirm(`Block ${activeTargetUser.userFullname || "this contact"}? They will not be able to send you messages, and you will not be able to send them messages.`);
      if (!shouldBlock) return;
      try {
        await setDoc(doc(window.netChatDB, "user", user.uid, "blockedUsers", blockedUid), { uid: blockedUid, userFullname: activeTargetUser.userFullname || "NetChat User", profileImage: activeTargetUser.profileImage || "", blockedAt: serverTimestamp() });
        toast("Contact blocked. Messaging in either direction is now denied by Firestore rules.");
        if (messagesUnsubscribe) { messagesUnsubscribe(); messagesUnsubscribe = null; }
        activeConversationId = null; activeTargetUser = null; activeChatData = null;
        const chatScreen = document.getElementById("chatScreen"); if (chatScreen) chatScreen.style.display = "none";
      } catch (error) { console.error("Block failed:", error); toast("Could not block contact. Check the deployed Firestore rules."); }
    });
  }
  if (label.startsWith("Export chat")) {
    item.addEventListener("click", async () => {
      chatDropdown.classList.remove("active"); resetMenuView();
      if (!activeConversationId) return toast("Open a chat first");
      try {
        const snap = await getDocs(query(collection(window.netChatDB, "chats", activeConversationId, "messages"), orderBy("timestamp", "asc")));
        const payload = snap.docs.map(d => ({ id: d.id, ...d.data(), timestamp: d.data().timestamp?.toDate?.().toISOString?.() || null }));
        const blob = new Blob([JSON.stringify({ conversationId: activeConversationId, conversationName: activeTargetUser?.userFullname || activeTargetUser?.groupName || "NetChat conversation", exportedAt: new Date().toISOString(), messageCount: payload.length, messages: payload }, null, 2)], { type: "application/json;charset=utf-8" });
        const url = URL.createObjectURL(blob); const a = document.createElement("a"); a.href = url; a.download = `netchat-${activeConversationId}-export.json`; a.style.display = "none"; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1500); toast(`Export prepared (${payload.length} messages)`);
      } catch (error) { console.error(error); toast("Could not export chat"); }
    });
  }
  if (label.startsWith("Add shortcut")) {
    item.addEventListener("click", async () => {
      chatDropdown.classList.remove("active"); resetMenuView();
      const installEvent = window.netChatDeferredInstallPrompt;
      if (installEvent) {
        try { await installEvent.prompt(); const result = await installEvent.userChoice; window.netChatDeferredInstallPrompt = null; toast(result?.outcome === "accepted" ? "NetChat added to your home screen" : "Home-screen installation was cancelled"); }
        catch (error) { console.error("PWA install prompt failed:", error); toast("Open your browser menu and choose Install app or Add to Home screen"); }
      } else {
        toast("To add NetChat: open your browser menu and choose Install app or Add to Home screen. This option appears when the site is served over HTTPS and meets install requirements.");
      }
    });
  }
  if (label.startsWith("Add to list")) {
    item.addEventListener("click", async () => {
      chatDropdown.classList.remove("active"); resetMenuView();
      if (!activeConversationId || !window.netChatAuthUser) return toast("Open a chat first");
      const uid = window.netChatAuthUser.uid;
      try {
        const listsRef = collection(window.netChatDB, "user", uid, "chatLists");
        const listsSnap = await getDocs(listsRef);
        const lists = listsSnap.docs.map(d => ({ id: d.id, ...d.data() })).filter(x => typeof x.name === "string");
        const choices = lists.map((list, index) => `${index + 1}. ${list.name}`).join("\n");
        const answer = prompt(`Choose a list by number, or type N to create a new list:\n${choices || "No lists yet."}\n\nN = New list`, lists.length ? "1" : "N");
        if (answer === null) return;
        let selectedList;
        if (answer.trim().toLowerCase() === "n" || answer.trim() === "") {
          const name = prompt("Name your list:")?.trim();
          if (!name) return;
          const listId = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || crypto.randomUUID();
          const listRef = doc(listsRef, listId);
          await setDoc(listRef, { name: name.slice(0, 60), conversationIds: arrayUnion(activeConversationId), updatedAt: serverTimestamp(), createdAt: serverTimestamp() }, { merge: true });
          selectedList = name;
        } else {
          const index = Number(answer) - 1;
          if (!Number.isInteger(index) || index < 0 || index >= lists.length) return toast("Choose a valid list number or N");
          const list = lists[index];
          await updateDoc(doc(listsRef, list.id), { conversationIds: arrayUnion(activeConversationId), updatedAt: serverTimestamp() });
          selectedList = list.name;
        }
        toast(`Conversation added to “${selectedList}”`);
      } catch (error) { console.error("Add to list failed:", error); toast("Could not save this conversation to your list. Check Firestore rules."); }
    });
  }
});

/* ---- mark all as read (used by the ⋮ quick menu) ---- */
async function netChatMarkAllRead() {
  try {
    const uid = window.netChatAuthUser.uid;
    const q = query(collection(window.netChatDB, "chats"), where("participants", "array-contains", uid));
    const snap = await getDocs(q);
    snap.docs.forEach((chatDoc) => {
      if ((chatDoc.data().unreadCount?.[uid] || 0) > 0) {
        updateDoc(chatDoc.ref, { [`unreadCount.${uid}`]: 0 });
      }
    });
    document.querySelectorAll("#chatList .badge").forEach((b) => b.remove());
    toast("All chats marked as read");
  } catch (error) {
    console.error("Mark all read failed:", error);
    toast("Could not update chats");
  }
}
window.netChatMarkAllRead = netChatMarkAllRead;

/* ---- chat list live search ---- */
document.getElementById("firstSearchBar")?.addEventListener("input", (event) => {
  chatSearchTerm = (event.target.value || "").trim().toLowerCase();
  applyChatListFilters();
});

/* ---- voice call button in chat header ---- */
document.getElementById("startVoiceCallBtn")?.addEventListener("click", () => startVideoCall(false));

/* ---- header camera → status composer ---- */
document.querySelector(".header-actions .icon-btn")?.addEventListener("click", () => openComposer("image"));

/* ---- copy NetChat ID from profile modal ---- */
document.querySelector("#userProfileModal .copy-icon")?.addEventListener("click", async () => {
  const id = document.getElementById("modalNetchatId")?.textContent || "";
  if (!id) return;
  try { await navigator.clipboard.writeText(id); toast("NetChat ID copied ✦"); } catch { toast(id); }
});

/* ---- lightbox reply: sends a reply that points at THIS photo/video ---- */
document.getElementById("lightboxReplyForm")?.addEventListener("submit", (event) => {
  event.preventDefault();
  const input = document.getElementById("lightboxReplyInput"), text = input.value.trim();
  if (!text || !messageInput || !currentFeedMessageId) return;
  const raw = lbRawIndex(), id = currentFeedMessageId;
  input.value = "";
  closeLightboxAll();
  startReplyTo(id, raw);
  messageInput.value = text;
  messageInput.dispatchEvent(new Event("input", { bubbles: true }));
  sendMsgBtn?.click();
});

/* ---- media-feed reaction buttons now write to Firestore ---- */
document.querySelectorAll("#mediaReactionPopup .reaction-emoji").forEach((btn) => {
  btn.addEventListener("click", () => {
    toggleMessageReaction(currentFeedMessageId || currentActionMessageId, btn.dataset.emoji);
    hideReactionPopup();
  });
});
const moreReactionsBtn = document.getElementById("moreReactionsBtn");
if (moreReactionsBtn) moreReactionsBtn.addEventListener("click", () => {
  const messageId = currentFeedMessageId || currentActionMessageId;
  if (!messageId) return toast("Open a message first");
  hideReactionPopup();
  if (typeof window.netChatPickEmoji === "function") window.netChatPickEmoji((emoji) => { if (emoji) toggleMessageReaction(messageId, emoji); });   // the existing NetChat emoji picker
});

/* ---- Esc closes message action sheet / reaction bar ---- */
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { closeMessageActions(); hideNxReactionBar(); window.NCMsg?.closeReactionBar(); }
});


/* ============================================================
   NETCHAT FEATURE SCREENS — Communities, Calls, Achievements,
   New Group, Broadcast, Starred Messages and Linked Devices.
   Data is stored per signed-in user where supported by current rules.
   ============================================================ */
(() => {
  const safe = (v) => String(v ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  let featureRoot, featureBody, featureTitle, activeFeature = "";
  const localKey = (suffix) => `netchat:${window.netChatAuthUser?.uid || "guest"}:${suffix}`;
  const localRead = (key, fallback=[]) => { try { return JSON.parse(localStorage.getItem(localKey(key)) || JSON.stringify(fallback)); } catch { return fallback; } };
  const localWrite = (key, value) => { try { localStorage.setItem(localKey(key), JSON.stringify(value)); } catch {} };
  function ensureRoot() {
    if (featureRoot) return;
    featureRoot = document.createElement("section");
    featureRoot.id = "netChatFeatureScreen";
    featureRoot.className = "nc-feature-screen";
    featureRoot.innerHTML = `<header class="nc-feature-head"><button type="button" class="nc-back" aria-label="Back"><span class="material-symbols-outlined">arrow_back</span></button><div><h2 id="ncFeatureTitle">NetChat</h2><p id="ncFeatureSubtitle">Your space</p></div><button type="button" class="nc-refresh" aria-label="Refresh"><span class="material-symbols-outlined">refresh</span></button></header><div class="nc-feature-body" id="ncFeatureBody"></div><div class="nc-feature-toast" id="ncFeatureToast" role="status"></div>`;
    document.querySelector(".main-app")?.appendChild(featureRoot);
    featureBody = featureRoot.querySelector("#ncFeatureBody");
    featureTitle = featureRoot.querySelector("#ncFeatureTitle");
    featureRoot.querySelector(".nc-back").addEventListener("click", closeFeature);
    featureRoot.querySelector(".nc-refresh").addEventListener("click", () => renderFeature(activeFeature));
  }
  function featureToast(message) {
    ensureRoot(); const el = featureRoot.querySelector("#ncFeatureToast"); el.textContent = message; el.classList.add("show"); setTimeout(() => el.classList.remove("show"), 2600);
  }
  function closeFeature() {
    featureRoot?.classList.remove("open"); activeFeature = "";
    const chatListEl = document.getElementById("chatList");
    const updatesEl = document.getElementById("updatesScreen");
    if (chatListEl) chatListEl.style.display = "";
    if (updatesEl) updatesEl.style.display = "none";
    document.querySelectorAll(".bottom-nav .nav-item").forEach(n => n.classList.toggle("active", n.id === "chatsNavBtn"));
  }
  function openFeature(id) { ensureRoot(); activeFeature = id; featureRoot.classList.add("open"); renderFeature(id); }
  window.netChatOpenFeature = openFeature;
  window.netChatCloseFeature = closeFeature;
  window.netChatTrackAchievementEvent = async (kind) => {
    const user = window.netChatAuthUser;
    if (!user || !window.netChatDB) return;
    try {
      await setDoc(doc(window.netChatDB, "user", user.uid, "appStats", "progress"), { [kind]: increment(1), updatedAt: serverTimestamp() }, { merge: true });
    } catch (e) { const stats = localRead("stats", {}); stats[kind] = (stats[kind] || 0) + 1; localWrite("stats", stats); }
  };
  const icon = (name) => `<span class="material-symbols-outlined">${name}</span>`;
  const empty = (title, text, action="") => `<div class="nc-empty">${icon("inbox")}<h3>${title}</h3><p>${text}</p>${action}</div>`;
  async function userAndDb() {
    try { await window.netChatUserReady; } catch {}
    const user = window.netChatAuthUser;
    if (!user || !window.netChatDB) throw new Error("Please sign in to use this feature.");
    return { user, db: window.netChatDB };
  }
  async function renderFeature(id) {
    ensureRoot(); activeFeature = id;
    const titles = { communities:"Communities", calls:"Calls", achievements:"Achievements", newGroup:"Create a group", broadcast:"Broadcast", starred:"Starred messages", linkedDevices:"Linked devices & accounts", chatBackup:"Chat backup & restore", archived:"Archived chats", blocked:"Blocked users", help:"Help Center", support:"Contact support", report:"Report a problem", storage:"Storage & data", changePassword:"Change password", accountInfo:"Account information", clearCache:"Clear web cache" };
    featureTitle.textContent = titles[id] || "NetChat";
    featureRoot.querySelector("#ncFeatureSubtitle").textContent = id === "achievements" ? "Calculated from your real activity" : "Connected to your NetChat account";
    featureBody.innerHTML = `<div class="nc-loading">${icon("progress_activity")} Loading…</div>`;
    try {
      if (window.netChatFeatureRenderers?.[id]) return await window.netChatFeatureRenderers[id](featureBody, { icon, empty, safe, toast: featureToast, reopen: () => renderFeature(id) });
      if (id === "communities") return await renderCommunities();
      if (id === "calls") return await renderCalls();
      if (id === "achievements") return await renderAchievements();
      if (id === "newGroup") return await renderNewGroup();
      if (id === "broadcast") return await renderBroadcast();
      if (id === "starred") return await renderStarred();
      if (id === "linkedDevices") return await renderLinkedDevicesSafe();
      if (id === "archived") return await renderArchived();
      if (id === "blocked") return await renderBlocked();
      featureBody.innerHTML = empty("Feature unavailable", "This section has no connected implementation in the supplied project.");
    } catch (error) {
      console.error(`NetChat ${id} screen failed:`, error);
      featureBody.innerHTML = `<div class="nc-error">${icon("cloud_off")}<h3>Could not load this screen</h3><p>${safe(error.message || "Check your connection and Firebase permissions.")}</p><button class="nc-btn" data-retry>Try again</button></div>`;
      featureBody.querySelector("[data-retry]")?.addEventListener("click", () => renderFeature(id));
    }
  }
  async function renderCommunities() {
    const {user,db}=await userAndDb();
    const uid=user.uid;
    let mine=[], publicList=[], invitations=[];
    // One-time migration for communities created by the older account-private implementation.
    try {
      const legacySnap=await getDocs(collection(db,"user",uid,"communities"));
      for(const oldDoc of legacySnap.docs){
        const old=oldDoc.data(); const sharedRef=doc(db,"communities",oldDoc.id); const existing=await getDoc(sharedRef);
        if(existing.exists()) continue;
        const batch=writeBatch(db);
        batch.set(sharedRef,{name:String(old.name||"Community").slice(0,60),description:String(old.description||"").slice(0,240),visibility:"private",ownerId:uid,createdAt:old.createdAt||serverTimestamp(),deleted:false,migratedFromLegacy:true});
        batch.set(doc(db,"communities",oldDoc.id,"members",uid),{uid,role:"owner",joinedAt:serverTimestamp()});
        batch.set(doc(db,"user",uid,"communityMemberships",oldDoc.id),{communityId:oldDoc.id,role:"owner",joinedAt:serverTimestamp()});
        batch.delete(oldDoc.ref); await batch.commit();
      }
    } catch(e) { console.warn("Legacy community migration skipped; old records were left untouched",e); }
    try {
      const mineSnap=await getDocs(collection(db,"user",uid,"communityMemberships"));
      const ids=mineSnap.docs.map(d=>({id:d.id,...d.data()}));
      mine=await Promise.all(ids.map(async m=>{try{const snap=await getDoc(doc(db,"communities",m.id));return snap.exists()?{id:snap.id,...snap.data(),membershipRole:m.role||"member"}:null;}catch(e){return null;}}));
      mine=mine.filter(c=>c&&!c.deleted);
    } catch(e) { console.warn("Community memberships could not be loaded",e); }
    try {
      const snap=await getDocs(query(collection(db,"communities"),where("visibility","==","public"),where("deleted","==",false)));
      publicList=snap.docs.map(d=>({id:d.id,...d.data()})).filter(c=>!c.deleted&&!mine.some(m=>m.id===c.id));
    } catch(e) { console.warn("Public community directory could not be loaded",e); }
    try {
      const snap=await getDocs(collection(db,"user",uid,"communityInvites"));
      invitations=await Promise.all(snap.docs.map(async d=>{try{const c=await getDoc(doc(db,"communities",d.id));return c.exists()?{id:c.id,...c.data(),inviteData:d.data()}:null;}catch(e){return null;}}));
      invitations=invitations.filter(c=>c&&!c.deleted);
    } catch(e) { console.warn("Community invitations could not be loaded",e); }

    const card=(c,mode)=>`<article class="nc-list-card"><div class="nc-avatar">${icon("groups")}</div><div class="nc-list-copy"><b>${safe(c.name||"Community")}<span class="vb-slot" data-vk="community_${safe(c.id)}"></span></b><p>${safe(c.description||"No description yet")}</p><small>${c.visibility==="public"?"Public":"Private"} · ${safe(c.ownerId===uid?"Owner":(c.membershipRole||"Member"))}</small><div class="nc-community-actions">${mode==="mine"?`<button class="nc-btn secondary" data-community-open="${safe(c.id)}">Open</button><button class="nc-btn secondary" data-community-group="${safe(c.id)}">Create group</button>${c.ownerId===uid?`<button class="nc-btn secondary" data-community-invite="${safe(c.id)}">Invite by UID</button><button class="nc-btn secondary" data-community-verify="${safe(c.id)}">Verification &amp; growth</button><button class="nc-btn danger" data-community-delete="${safe(c.id)}">Delete</button>`:""}`:mode==="public"?`<button class="nc-btn" data-community-join="${safe(c.id)}">Join community</button>`:`<button class="nc-btn" data-community-accept="${safe(c.id)}">Accept invitation</button><button class="nc-btn secondary" data-community-decline="${safe(c.id)}">Decline</button>`}</div></div></article>`;

    featureBody.innerHTML=`<div class="nc-hero"><div class="nc-hero-icon">${icon("groups_3")}</div><div><h3>Communities</h3><p>Create public or private spaces, discover public communities, invite members, and create group chats inside a community.</p></div></div>
      <form id="ncCommunityForm" class="nc-form"><label>Community name<input name="name" maxlength="60" required placeholder="e.g. School Friends"></label><label>Description<textarea name="description" maxlength="240" placeholder="What is this community about?"></textarea></label><label>Who can find it?<select name="visibility"><option value="private">Private — invite only</option><option value="public">Public — listed for discovery</option></select></label><button class="nc-btn" type="submit">${icon("add_circle")} Create community</button></form>
      <h3 class="nc-section-title">Your communities <span>${mine.length}</span></h3><div class="nc-list">${mine.length?mine.map(c=>card(c,"mine")).join(""):empty("No communities yet","Create one above or join a public community below.")}</div>
      <h3 class="nc-section-title">Invitations <span>${invitations.length}</span></h3><div class="nc-list">${invitations.length?invitations.map(c=>card(c,"invite")).join(""):empty("No invitations","Private community invitations sent to your account appear here.")}</div>
      <h3 class="nc-section-title">Discover public communities <span>${publicList.length}</span></h3><div class="nc-list">${publicList.length?publicList.map(c=>card(c,"public")).join(""):empty("No public communities found","Create a public community or check back later.")}</div>
      <p class="nc-note">Public communities can be discovered and joined. Private communities stay out of the directory and require an invitation. Community group chats use your existing Chats list and message system.</p>`;

    featureBody.querySelector("#ncCommunityForm").addEventListener("submit",async e=>{
      e.preventDefault(); const fd=new FormData(e.currentTarget); const name=String(fd.get("name")||"").trim(); const description=String(fd.get("description")||"").trim(); const visibility=String(fd.get("visibility")||"private"); if(!name)return;
      try {
        const communityRef=doc(collection(db,"communities")); const batch=writeBatch(db);
        batch.set(communityRef,{name,description,visibility,ownerId:uid,createdAt:serverTimestamp(),deleted:false});
        batch.set(doc(db,"communities",communityRef.id,"members",uid),{uid,role:"owner",joinedAt:serverTimestamp()});
        batch.set(doc(db,"user",uid,"communityMemberships",communityRef.id),{communityId:communityRef.id,role:"owner",joinedAt:serverTimestamp()});
        await batch.commit(); await window.netChatTrackAchievementEvent?.("community"); featureToast("Community created"); await renderCommunities();
      } catch(err) { console.error("Create community failed",err); featureToast("Could not create community. Check that the updated Firestore rules are published."); }
    });

    featureBody.querySelectorAll("[data-community-join]").forEach(btn=>btn.addEventListener("click",async()=>{
      const id=btn.dataset.communityJoin; try{const cRef=doc(db,"communities",id);const snap=await getDoc(cRef);if(!snap.exists()||snap.data().visibility!=="public"||snap.data().deleted)throw new Error("This community is not available to join.");const batch=writeBatch(db);const evRef=doc(db,"communities",id,"joinEvents",uid);const evSnap=await getDoc(evRef);if(!evSnap.exists())batch.set(evRef,{uid,joinedAt:serverTimestamp()});batch.set(doc(db,"communities",id,"members",uid),{uid,role:"member",joinedAt:serverTimestamp()});batch.set(doc(db,"user",uid,"communityMemberships",id),{communityId:id,role:"member",joinedAt:serverTimestamp()});await batch.commit();featureToast("Joined community");await renderCommunities();}catch(err){console.error("Join community failed",err);featureToast(err.message||"Could not join community. Check Firestore rules.");}
    }));

    featureBody.querySelectorAll("[data-community-invite]").forEach(btn=>btn.addEventListener("click",async()=>{
      const id=btn.dataset.communityInvite; const targetUid=prompt("Enter the invitee's exact NetChat user UID:"); if(!targetUid||!targetUid.trim()||targetUid.trim()===uid)return; const invitee=targetUid.trim();
      try{const cSnap=await getDoc(doc(db,"communities",id));if(!cSnap.exists()||cSnap.data().ownerId!==uid)throw new Error("Only the owner can invite members.");const batch=writeBatch(db);batch.set(doc(db,"communities",id,"invites",invitee),{inviteeUid:invitee,invitedBy:uid,createdAt:serverTimestamp()});batch.set(doc(db,"user",invitee,"communityInvites",id),{communityId:id,invitedBy:uid,createdAt:serverTimestamp()});await batch.commit();featureToast("Invitation sent to that UID");}catch(err){console.error("Invite failed",err);featureToast("Could not send invitation. Check the UID and Firestore rules.");}
    }));

    featureBody.querySelectorAll("[data-community-accept]").forEach(btn=>btn.addEventListener("click",async()=>{
      const id=btn.dataset.communityAccept; try{const cSnap=await getDoc(doc(db,"communities",id));if(!cSnap.exists()||cSnap.data().deleted)throw new Error("Community not available.");const batch=writeBatch(db);const evRef=doc(db,"communities",id,"joinEvents",uid);const evSnap=await getDoc(evRef);if(!evSnap.exists())batch.set(evRef,{uid,joinedAt:serverTimestamp()});batch.set(doc(db,"communities",id,"members",uid),{uid,role:"member",joinedAt:serverTimestamp()});batch.set(doc(db,"user",uid,"communityMemberships",id),{communityId:id,role:"member",joinedAt:serverTimestamp()});batch.delete(doc(db,"communities",id,"invites",uid));batch.delete(doc(db,"user",uid,"communityInvites",id));await batch.commit();featureToast("Invitation accepted");await renderCommunities();}catch(err){console.error("Accept invite failed",err);featureToast("Could not accept invitation. Check Firestore rules.");}
    }));
    featureBody.querySelectorAll("[data-community-decline]").forEach(btn=>btn.addEventListener("click",async()=>{const id=btn.dataset.communityDecline;try{const batch=writeBatch(db);batch.delete(doc(db,"communities",id,"invites",uid));batch.delete(doc(db,"user",uid,"communityInvites",id));await batch.commit();featureToast("Invitation declined");await renderCommunities();}catch(err){console.error(err);featureToast("Could not decline invitation.");}}));

    featureBody.querySelectorAll("[data-community-verify]").forEach(btn=>btn.addEventListener("click",()=>{ const c=mine.find(x=>x.id===btn.dataset.communityVerify); if(window.netChatOpenVerification) window.netChatOpenVerification({type:"community",id:btn.dataset.communityVerify,name:c?.name}); else toast("Verification is still loading"); }));
    featureBody.querySelectorAll("[data-community-open]").forEach(btn=>btn.addEventListener("click",async()=>{
      const id=btn.dataset.communityOpen; const c=mine.find(x=>x.id===id); if(!c)return; let members=[],groups=[];try{const s=await getDocs(collection(db,"communities",id,"members"));members=s.docs.map(d=>({id:d.id,...d.data()}));}catch(e){}try{const s=await getDocs(collection(db,"communities",id,"groups"));groups=s.docs.map(d=>({id:d.id,...d.data()}));}catch(e){}
      featureBody.innerHTML=`<button class="nc-btn secondary" id="ncCommunityBack">← Back to communities</button><div class="nc-hero"><div class="nc-hero-icon">${icon("groups_3")}</div><div><h3>${safe(c.name)}<span class="vb-slot" data-vk="community_${safe(c.id)}"></span></h3><p>${safe(c.description||"Community space")} · ${c.visibility==="public"?"Public":"Private"}</p></div></div><h3 class="nc-section-title">Members <span>${members.length}</span></h3><div class="nc-list">${members.length?members.slice().sort((a,b)=>({owner:0,admin:1}[a.role]??2)-({owner:0,admin:1}[b.role]??2)).map(m=>`<article class="nc-list-card nc-member-card" data-member-uid="${safe(m.uid||m.id)}"><div class="nc-avatar nc-member-av"><img src="default-avatar.png" alt="" data-avatar="true" loading="lazy" width="48" height="48"></div><div class="nc-list-copy"><b class="nc-member-name">${m.uid===uid?"You":"Loading…"}</b><small class="nc-member-id"></small></div><span class="nc-role-badge nc-role-${safe(m.role||"member")}">${safe(({owner:"Owner",admin:"Admin"})[m.role]||"Member")}</span></article>`).join(""):empty("No members loaded","Check membership permissions.")}</div><h3 class="nc-section-title">Groups in this community <span>${groups.length}</span></h3><div class="nc-list">${groups.length?groups.map(g=>`<article class="nc-list-card"><div class="nc-avatar">${icon("forum")}</div><div class="nc-list-copy"><b>${safe(g.name||"Group chat")}</b><p>${safe(g.chatId||g.id)}</p></div><button class="nc-btn secondary" data-open-community-chat="${safe(g.chatId||g.id)}">Open chat</button></article>`).join(""):empty("No groups yet","Create a group from this community's card.")}</div>`;
      /* Real member profiles (photo, real name, NetChat ID; never e-mail). Live listeners are capped at 40 and cleaned up on leaving. */
      (window.__ncMemberUnsubs||[]).forEach(u=>{try{u();}catch{}}); window.__ncMemberUnsubs=[];
      [...featureBody.querySelectorAll(".nc-member-card")].slice(0,40).forEach(card=>{const mu=card.dataset.memberUid; window.__ncMemberUnsubs.push(onSnapshot(doc(db,"user",mu),snap=>{const p=snap.exists()?snap.data():null; const img=card.querySelector("img"); if(p&&p.profileImage&&/^https?:/.test(p.profileImage)){img.dataset.avFallback="0";img.src=p.profileImage;}else img.src="default-avatar.png"; card.querySelector(".nc-member-name").textContent=(mu===uid?"You · ":"")+(p?.userFullname||"NetChat user"); card.querySelector(".nc-member-id").textContent=p?.netChatID||"";},()=>{card.querySelector(".nc-member-name").textContent="NetChat user";}));});
      featureBody.querySelector("#ncCommunityBack")?.addEventListener("click",()=>{(window.__ncMemberUnsubs||[]).forEach(u=>{try{u();}catch{}});window.__ncMemberUnsubs=[];renderCommunities();});featureBody.querySelectorAll("[data-open-community-chat]").forEach(b=>b.addEventListener("click",()=>{const chatId=b.dataset.openCommunityChat;closeFeature();document.getElementById("chatsNavBtn")?.click();const card=[...document.querySelectorAll(".chat-card[data-conversation-id]")].find(el=>el.dataset.conversationId===chatId);if(card)card.click();else featureToast("Group created. If it is not visible yet, refresh Chats and try again.");}));
    }));

    featureBody.querySelectorAll("[data-community-group]").forEach(btn=>btn.addEventListener("click",async()=>{
      const id=btn.dataset.communityGroup; const c=mine.find(x=>x.id===id); if(!c)return; const name=prompt("Name for the new group chat inside "+c.name+":",c.name+" group");if(!name||!name.trim())return;
      try{const membersSnap=await getDocs(collection(db,"communities",id,"members"));const participants=[...new Set(membersSnap.docs.map(d=>d.id))];if(!participants.includes(uid))throw new Error("You are not a member of this community.");if(participants.length<2)throw new Error("Invite at least one other member before creating a group chat.");if(participants.length>100)throw new Error("This group currently supports up to 100 community members.");const chatRef=doc(collection(db,"chats"));const batch=writeBatch(db);batch.set(chatRef,{isGroup:true,type:"group",groupName:name.trim(),createdBy:uid,createdAt:serverTimestamp(),participants:[uid],communityId:id,communityName:c.name,unreadCount:{[uid]:0},lastMessage:"Community group created",lastMessageSenderId:uid,lastMessageAt:serverTimestamp(),lastMessageStatus:"sent"});batch.set(doc(db,"communities",id,"groups",chatRef.id),{chatId:chatRef.id,name:name.trim(),createdBy:uid,createdAt:serverTimestamp()});await batch.commit();const refused=await window.netChatAddMembers(chatRef,participants.filter(x=>x!==uid));await window.netChatTrackAchievementEvent?.("group");featureToast(refused?`Group created. ${refused} could not be added because of their privacy settings.`:"Community group created. Find it in Chats → Groups.");}catch(err){console.error("Create community group failed",err);featureToast(err.message||"Could not create group. Check Firestore rules.");}
    }));

    featureBody.querySelectorAll("[data-community-delete]").forEach(btn=>btn.addEventListener("click",async()=>{const id=btn.dataset.communityDelete;if(!confirm("Delete this community? It will be marked deleted and hidden from the directory."))return;try{await updateDoc(doc(db,"communities",id),{deleted:true,deletedAt:serverTimestamp()});featureToast("Community deleted");await renderCommunities();}catch(err){console.error(err);featureToast("Could not delete community. Only its owner can delete it.");}}));
  }
  async function renderCalls() {
    const {user,db}=await userAndDb(); let records=[];
    try {
      const [outgoing,incoming,grouped]=await Promise.all([getDocs(query(collection(db,"calls"),where("offer.callerId","==",user.uid))),getDocs(query(collection(db,"calls"),where("offer.receiverId","==",user.uid))),getDocs(query(collection(db,"calls"),where("participants","array-contains",user.uid))).catch(()=>({docs:[]}))]);
      const map=new Map(); [...outgoing.docs,...incoming.docs,...grouped.docs].forEach(d=>map.set(d.id,{id:d.id,...d.data()})); records=[...map.values()].sort((a,b)=>((b.offer?.createdAt?.toMillis?.()||0)-(a.offer?.createdAt?.toMillis?.()||0)));
    } catch(e) { records=localRead("calls",[]); }
    // Resolve the other person for every call so the list shows a real name and profile picture (never a raw ID).
    const peerOf = (c) => { const o = c.offer || {}; if ((c.participants || []).length > 2) return o.callerId === user.uid ? (c.participants || []).find((u) => u !== user.uid) : o.callerId; return o.callerId === user.uid ? o.receiverId : o.callerId; };
    const peerIds = [...new Set(records.map(peerOf).filter(Boolean))].slice(0, 80);
    const peers = new Map();
    await Promise.all(peerIds.map(async (id) => { try { const ps = await getDoc(doc(db, "user", id)); peers.set(id, ps.exists() ? ps.data() : {}); } catch (_) { peers.set(id, {}); } }));
    const fmtDur = (sec) => { const m = Math.floor(sec / 60), r = sec % 60; return m ? `${m}m ${String(r).padStart(2, "0")}s` : `${r}s`; };
    const callRow = (c) => {
      const offer = c.offer || {}, outgoing = offer.callerId === user.uid, peerId = peerOf(c), peer = peers.get(peerId) || {}, isGroupCall = (c.participants || []).length > 2;
      const isVoice = (c.callType || offer.callType) === "voice", kind = isVoice ? "voice" : "video";
      const created = offer.createdAt?.toMillis ? offer.createdAt.toMillis() : 0, ans = c.answeredAt?.toMillis ? c.answeredAt.toMillis() : 0, end = c.endedAt?.toMillis ? c.endedAt.toMillis() : 0;
      const answered = !!ans || c.status === "connected" || (c.status === "ended" && !!c.answeredAt);
      let label, tone;
      if (c.status === "rejected") { label = "Rejected"; tone = "bad"; }
      else if (answered) { label = ans && end && end > ans ? `Answered · ${fmtDur(Math.round((end - ans) / 1000))}` : "Answered"; tone = "good"; }
      else { label = outgoing ? "No answer" : "Missed"; tone = "bad"; }
      const title = !answered && !outgoing && c.status !== "rejected" ? `Missed ${kind} call` : `${outgoing ? "Outgoing" : "Incoming"} ${kind} call`;
      const when = created ? new Date(created).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "Date unavailable";
      const name = isGroupCall ? (c.title || "Group call") + ` (${(c.participants || []).length})` : (peer.userFullname || "NetChat user");
      const dirIcon = tone === "bad" && !outgoing ? "call_missed" : outgoing ? "call_made" : "call_received";
      return `<button type="button" class="ncl-row" data-peer="${safe(peerId || "")}"><span class="ncl-avatar">${peer.profileImage ? `<img src="${safe(peer.profileImage)}" alt="" loading="lazy" onerror="this.remove()">` : icon("person")}<span class="ncl-kind ${kind}">${icon(isVoice ? "call" : "videocam")}</span></span>
        <span class="ncl-copy"><b>${safe(name)}</b><small class="${tone}">${icon(dirIcon)}<span>${safe(title)}</span></small><small class="ncl-when">${safe(when)}</small></span>
        <span class="ncl-pill ${tone}">${safe(label)}</span></button>`;
    };
    featureBody.innerHTML = `<div class="nc-hero"><div class="nc-hero-icon">${icon("call")}</div><div><h3>Your call history</h3><p>Calls placed and received on this account.</p></div></div>
      ${records.length ? `<div class="ncl-list">${records.map(callRow).join("")}</div>` : empty("No calls yet", "Your completed and missed calls will appear here.", `<button class="nc-btn" data-go-chats>Go to chats</button>`)}`;
    featureBody.querySelectorAll(".ncl-row").forEach((row) => row.addEventListener("click", async () => {
      const id = row.dataset.peer; if (!id) return;
      try { const ps = await getDoc(doc(db, "user", id)); if (!ps.exists()) return; closeFeature(); await window.netChatOpenConversation({ ...ps.data(), uid: id, isGroup: false }, [user.uid, id].sort().join("_"), { focus: true }); } catch (_) {}
    }));
    featureBody.querySelector("[data-go-chats]")?.addEventListener("click",()=>{closeFeature();document.getElementById("chatsNavBtn")?.click();});
  }
  async function renderAchievements() {
    const {user,db}=await userAndDb(); let stats=localRead("stats",{});
    try { const snap=await getDoc(doc(db,"user",user.uid,"appStats","progress")); if(snap.exists()) stats={...stats,...snap.data()}; } catch(e) {}
    const achievements=[
      {id:"first-message",name:"First Hello",desc:"Send your first message",icon:"waving_hand",key:"message",goal:1},
      {id:"chatter-10",name:"Conversation Starter",desc:"Send 10 messages",icon:"forum",key:"message",goal:10},
      {id:"chatter-100",name:"Chat Champion",desc:"Send 100 messages",icon:"military_tech",key:"message",goal:100},
      {id:"status-1",name:"On the Story",desc:"Post your first status update",icon:"add_a_photo",key:"status",goal:1},
      {id:"status-10",name:"Storyteller",desc:"Post 10 status updates",icon:"auto_stories",key:"status",goal:10},
      {id:"group-1",name:"Team Builder",desc:"Create your first group chat",icon:"groups",key:"group",goal:1},
      {id:"community-1",name:"Community Founder",desc:"Create your first community",icon:"groups_3",key:"community",goal:1},
      {id:"call-1",name:"Say Hello",desc:"Place your first call",icon:"call",key:"call",goal:1}
    ];
    const total=achievements.filter(a=>(Number(stats[a.key]||0)>=a.goal)).length;
    featureBody.innerHTML=`<div class="nc-achievement-summary"><div class="nc-achievement-medal">${icon("emoji_events")}</div><div><strong>${total} / ${achievements.length}</strong><p>Achievements unlocked</p><div class="nc-progress"><i style="width:${Math.round(total/achievements.length*100)}%"></i></div></div></div><div class="nc-achievement-grid">${achievements.map(a=>{const count=Number(stats[a.key]||0),done=count>=a.goal;return `<article class="nc-achievement ${done?"unlocked":"locked"}"><div class="nc-achievement-icon">${icon(a.icon)}</div><div class="nc-achievement-copy"><b>${safe(a.name)}</b><p>${safe(a.desc)}</p><small>${done?"Unlocked":`${Math.min(count,a.goal)} / ${a.goal} progress`}</small></div><span class="nc-achievement-state">${icon(done?"verified":"lock")}</span></article>`}).join("")}</div><p class="nc-note">Progress is tracked from actions performed after this update is installed. Older messages and statuses are not automatically counted.</p>`;
  }
  async function renderNewGroup() {
    const {user,db}=await userAndDb(); let contacts=[];
    try { const snap=await getDocs(collection(db,"user",user.uid,"contacts")); contacts=await Promise.all(snap.docs.map(async d=>{let data=d.data();let uid=d.id; if(data.uid)uid=data.uid; if(data.contactUid)uid=data.contactUid; if(data.userId)uid=data.userId; if(data.userFullname||data.name) return {uid,...data}; const profile=await getDoc(doc(db,"user",uid)); return profile.exists()?{uid,...profile.data()}:null;})); contacts=contacts.filter(c=>c&&c.uid!==user.uid); } catch(e) { console.warn("Contact list could not be loaded",e); }
    featureBody.innerHTML=`<div class="nc-hero"><div class="nc-hero-icon">${icon("group_add")}</div><div><h3>Start a group conversation</h3><p>Choose at least one other contact and give the group a name.</p></div></div><form id="ncGroupForm" class="nc-form"><div class="nc-group-photo-picker"><div class="nc-group-photo-preview" id="ncGroupPhotoPreview"><span class="material-symbols-outlined">groups</span></div><div><b>Group profile photo</b><p>Choose a clear square image. JPG, PNG or WebP, up to 5 MB.</p><label class="nc-btn secondary nc-file-button">Upload photo<input id="ncGroupPhotoFile" type="file" accept="image/png,image/jpeg,image/webp" hidden></label></div></div><label>Group name<input name="name" maxlength="60" required placeholder="e.g. Class of 2026"></label><label>Group description<input name="description" maxlength="240" placeholder="What is this group about?"></label><label>Search contacts<input id="ncContactSearch" placeholder="Search by name or NetChat ID"></label><div id="ncContactList" class="nc-contact-list">${contacts.length?contacts.map(c=>`<label class="nc-contact"><input type="checkbox" name="member" value="${safe(c.uid)}"><img src="${safe(c.profileImage||"default-avatar.png")}" alt=""><span><b>${safe(c.userFullname||c.name||"NetChat User")}</b><small>${safe(c.netChatID||c.uid)}</small></span></label>`).join(""):empty("No contacts found","Add/accept contacts first, then come back to create a group.")}</div><button class="nc-btn" type="submit">${icon("group_add")} Create group chat</button></form>`;
    featureBody.querySelector("#ncContactSearch")?.addEventListener("input",e=>{const term=e.target.value.toLowerCase();featureBody.querySelectorAll(".nc-contact").forEach(row=>row.hidden=!row.textContent.toLowerCase().includes(term));});
    let selectedGroupPhoto = null;
    const photoInput = featureBody.querySelector("#ncGroupPhotoFile");
    photoInput?.addEventListener("change", () => {
      const file = photoInput.files?.[0];
      if (!file) return;
      if (!["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > 5 * 1024 * 1024) {
        photoInput.value = "";
        featureToast("Choose JPG, PNG or WebP under 5 MB");
        return;
      }
      selectedGroupPhoto = file;
      const preview = featureBody.querySelector("#ncGroupPhotoPreview");
      if (preview) preview.innerHTML = `<img src="${URL.createObjectURL(file)}" alt="Group photo preview">`;
    });
    featureBody.querySelector("#ncGroupForm").addEventListener("submit", async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const submit = form.querySelector('button[type="submit"]');
      if (submit.disabled) return;
      const formData = new FormData(form);
      const name = String(formData.get("name") || "").trim();
      const description = String(formData.get("description") || "").trim();
      const selected = [...featureBody.querySelectorAll('input[name="member"]:checked')].map((input) => input.value);
      if (!name || !selected.length) { featureToast("Choose at least one contact"); return; }
      const participants = [...new Set([user.uid, ...selected])];
      const unreadCount = Object.fromEntries(participants.map((uid) => [uid, 0]));
      submit.disabled = true;
      submit.setAttribute("aria-busy", "true");
      const original = submit.innerHTML;
      submit.innerHTML = `<span class="material-symbols-outlined spin">progress_activity</span> Creating group…`;
      try {
        const groupRef = doc(collection(db, "chats"));
        let groupImage = "";
        if (selectedGroupPhoto) {
          submit.innerHTML = `<span class="material-symbols-outlined spin">progress_activity</span> Uploading photo…`;
          groupImage = (await uploadChatMediaToCloudinary(selectedGroupPhoto)).url;
        }
        await setDoc(groupRef, {
          isGroup: true, type: "group", groupName: name, groupDescription: description,
          groupImage, createdBy: user.uid, ownerId: user.uid, admins: [user.uid],
          createdAt: serverTimestamp(), participants: [user.uid], unreadCount: { [user.uid]: 0 }, lastMessage: "Group created",
          lastMessageSenderId: user.uid, lastMessageAt: serverTimestamp(), lastMessageStatus: "sent",
          memberCanEditInfo: false, memberCanAddOthers: false, onlyAdminsCanMessage: false
        });
        const refused = await window.netChatAddMembers(groupRef, participants.filter((id) => id !== user.uid));
        await window.netChatTrackAchievementEvent?.("group");
        featureToast(refused ? `Group created. ${refused} could not be added because of their privacy settings.` : "Group created");
        closeFeature();
        document.getElementById("chatsNavBtn")?.click();
      } catch (error) {
        console.error("Group create/photo upload failed:", error);
        featureToast(error.message?.includes("Cloudinary") ? error.message : "Could not create group. Check connection and Firestore rules.");
        submit.disabled = false;
        submit.removeAttribute("aria-busy");
        submit.innerHTML = original;
      }
    });
  }
  async function renderBroadcast() {
    const { user, db } = await userAndDb();
    let contacts = [];
    try {
      const snap = await getDocs(collection(db, "user", user.uid, "contacts"));
      contacts = await Promise.all(snap.docs.map(async (contactDoc) => {
        const uid = contactDoc.data().uid || contactDoc.data().contactUid || contactDoc.id;
        if (!uid || uid === user.uid) return null;
        const profileSnap = await getDoc(doc(db, "user", uid));
        if (!profileSnap.exists()) return null;
        const blockedSnap = await getDoc(doc(db, "user", user.uid, "blockedUsers", uid)).catch(() => null);
        return { uid, ...profileSnap.data(), blocked: !!blockedSnap?.exists() };
      }));
      contacts = contacts.filter(Boolean);
    } catch (error) { console.warn("Broadcast contacts could not be loaded:", error); }

    featureBody.innerHTML = `<div class="nc-hero"><div class="nc-hero-icon">${icon("campaign")}</div><div><h3>Broadcast message</h3><p>Send the same message individually to selected contacts.</p></div></div><form id="ncBroadcastForm" class="nc-form"><label>Message<textarea name="message" required maxlength="2000" placeholder="Write your broadcast message…"></textarea></label><div class="nc-contact-list">${contacts.length ? contacts.map(c => `<label class="nc-contact"><input type="checkbox" name="member" value="${safe(c.uid)}" ${c.blocked ? "disabled" : ""}><img src="${safe(c.profileImage || "default-avatar.png")}" alt=""><span><b>${safe(c.userFullname || "NetChat User")}</b><small>${safe(c.netChatID || c.uid)}${c.blocked ? " · You blocked this contact" : ""}</small></span></label>`).join("") : empty("No contacts available", "Add contacts before sending a broadcast.")}</div><button class="nc-btn" type="submit">${icon("send")} Send broadcast</button><p class="nc-note" id="ncBroadcastStatus" aria-live="polite"></p></form>`;

    featureBody.querySelector("#ncBroadcastForm").addEventListener("submit", async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const message = String(new FormData(form).get("message") || "").trim();
      const selected = [...form.querySelectorAll('input[name="member"]:checked')].map(input => input.value);
      if (!message || !selected.length) return featureToast("Choose contacts and enter a message");
      const submit = form.querySelector('button[type="submit"]');
      const status = form.querySelector("#ncBroadcastStatus");
      const originalLabel = submit.innerHTML;
      submit.disabled = true;
      let sent = 0;
      const failures = [];
      for (let index = 0; index < selected.length; index++) {
        const peerUid = selected[index];
        if (!peerUid || peerUid === user.uid) continue;
        if (status) status.textContent = `Sending ${index + 1} of ${selected.length}…`;
        try {
          // Respect the sender's own block list before touching this conversation.
          const ownBlock = await getDoc(doc(db, "user", user.uid, "blockedUsers", peerUid));
          if (ownBlock.exists()) throw new Error("Contact is blocked by you");
          const chatId = [user.uid, peerUid].sort().join("_");
          const chatRef = doc(db, "chats", chatId);
          let chatSnap = await getDoc(chatRef);
          if (chatSnap.exists()) {
            const participants = chatSnap.data().participants || [];
            if (!participants.includes(user.uid) || !participants.includes(peerUid) || participants.length !== 2) {
              throw new Error("Existing conversation participants do not match this contact");
            }
          } else {
            // Create the canonical parent first; message rules require membership.
            const participants = [user.uid, peerUid].sort();
            await setDoc(chatRef, {
              participants,
              unreadCount: { [user.uid]: 0, [peerUid]: 0 },
              lastMessage: "",
              lastMessageSenderId: user.uid,
              lastMessageAt: serverTimestamp(),
              lastMessageStatus: "sent",
              createdAt: serverTimestamp(),
              ...window.netChatNewChatTimer()
            });
            chatSnap = await getDoc(chatRef);
          }
          
          
                    let messageRef;
          try {
            messageRef = await addDoc(collection(chatRef, "messages"), {
              ...window.netChatExpiry(chatSnap.data()),
              senderId: user.uid, text: message, media: [], timestamp: serverTimestamp(),
              status: "sent", broadcast: true, clientId: crypto.randomUUID()
            });
          } catch (firstError) {
            // Older deployed rules may not whitelist 'broadcast'/'clientId' — retry minimal.
            messageRef = await addDoc(collection(chatRef, "messages"), {
              ...window.netChatExpiry(chatSnap.data()),
              senderId: user.uid, text: message, media: [], timestamp: serverTimestamp(), status: "sent"
            });
          }
          const previewUpdate = {
            lastMessage: message,
            lastMessageSenderId: user.uid,
            lastMessageAt: serverTimestamp(),
            lastMessageStatus: "sent",
            lastMessageId: messageRef.id,
            [`unreadCount.${peerUid}`]: increment(1)
          };
          try {
            await updateDoc(chatRef, previewUpdate);
          } catch (updateError) {
            // Older rules may not whitelist 'lastMessageId' — retry without it.
            delete previewUpdate.lastMessageId;
            await updateDoc(chatRef, previewUpdate);
          }
          sent++;

        }          catch (error) {
          console.error("Broadcast delivery failed", peerUid, error);
          const msg = error?.code === "permission-denied"
            ? "Blocked by recipient or outdated rules"
            : (error?.message || "Delivery failed");
          failures.push({ uid: peerUid, message: msg });
        }

      }
      submit.disabled = false;
      submit.innerHTML = originalLabel;
      if (status) status.textContent = `Delivered to ${sent} of ${selected.length}. ${failures.length ? `${failures.length} failed.` : "All selected contacts received the broadcast."}`;
      featureToast(`Broadcast sent to ${sent} of ${selected.length} contacts${failures.length ? ` · ${failures.length} failed` : ""}`);
      if (failures.length) console.warn("Broadcast failures:", failures);
      if (sent) await window.netChatTrackAchievementEvent?.("message");
    });
  }

  async function renderStarred() {
    const {user,db}=await userAndDb(); let chats=[]; try{const snap=await getDocs(query(collection(db,"chats"),where("participants","array-contains",user.uid)));chats=snap.docs.map(d=>({id:d.id,...d.data()})).filter(c=>c.groupDeleted!==true);}catch(e){}
    let messages=[]; for(const chat of chats){try{const snap=await getDocs(collection(db,"chats",chat.id,"messages"));snap.docs.forEach(d=>{const m=d.data();if(m.starred===true||m.starredBy?.includes?.(user.uid)||(m.stars?.[user.uid]===true))messages.push({id:d.id,chatId:chat.id,...m});});}catch(e){}}
    featureBody.innerHTML=`<div class="nc-hero"><div class="nc-hero-icon">${icon("star")}</div><div><h3>Saved messages</h3><p>Messages you have starred for quick access.</p></div></div><div class="nc-list">${messages.length?messages.map(m=>`<article class="nc-list-card"><div class="nc-avatar">${icon("star")}</div><div class="nc-list-copy"><b>${safe(m.senderId===user.uid?"You":"Message")}</b><p>${safe(m.text||"Media message")}</p><small>${safe(m.timestamp?.toDate?m.timestamp.toDate().toLocaleString():"Saved message")}</small></div></article>`).join(""):empty("No starred messages found","Starred-message support depends on your current message schema and rules.")}</div>`;
  }
  /* The real screen lives in netchat-devices.js. If it did not register (file missing, or an old cached copy), try to
     load it now; if that fails show the real reason and a one-tap repair instead of the old "not configured" placeholder. */
  async function renderLinkedDevicesSafe() {
    let err = null;
    if (!window.netChatFeatureRenderers?.linkedDevices) { try { await import("./netchat-devices.js"); } catch (e) { err = e; console.error("Linked devices module failed to load:", e); } }
    const r = window.netChatFeatureRenderers?.linkedDevices;
    if (r) return await r(featureBody, { icon, empty, safe, toast: featureToast, reopen: () => renderFeature("linkedDevices") });
    featureBody.innerHTML = `<div class="nc-error">${icon("error")}<h3>Linked devices could not load</h3><p>${safe(err?.message || "The linked-devices file did not load. This usually means an old saved copy of the app is being used.")}</p><button class="nc-btn" data-repair>Repair and reload</button></div>`;
    featureBody.querySelector("[data-repair]")?.addEventListener("click", async () => {
      try { const regs = await navigator.serviceWorker?.getRegistrations?.(); for (const g of regs || []) await g.unregister(); } catch (_) {}
      try { for (const k of await caches.keys()) await caches.delete(k); } catch (_) {}
      location.reload();
    });
  }
  function renderLinkedDevices(){featureBody.innerHTML=`<div class="nc-hero"><div class="nc-hero-icon">${icon("devices")}</div><div><h3>Linked devices</h3><p>Review the devices you have connected to NetChat.</p></div></div>${empty("No linked devices recorded","Device pairing is not configured yet. This screen is ready, but secure QR pairing requires a backend/session design.")}<div class="nc-note">For your security, this page does not invent or display fake sessions.</div>`;}
  async function renderBlocked() {
    const { user, db } = await userAndDb();
    const snap = await getDocs(collection(db, "user", user.uid, "blockedUsers"));
    const items = await Promise.all(snap.docs.map(async (item) => {
      const stored = item.data();
      const profile = await getSenderProfile(item.id).catch(() => null);
      return { id: item.id, ...stored, ...(profile || {}) };
    }));
    featureBody.innerHTML = `<div class="nc-hero"><div class="nc-hero-icon">${icon("block")}</div><div><h3>Blocked users</h3><p>Manage the accounts in your blocked list. Unblocking takes effect immediately.</p></div></div><div class="nc-list">${items.length ? items.map((item) => `<article class="nc-list-card"><img class="nc-member-avatar" src="${safe(item.profileImage || "default-avatar.png")}" alt=""><div class="nc-list-copy"><b>${safe(item.userFullname || "NetChat User")}</b><small>${safe(item.netChatID || item.id)}</small></div><button class="nc-btn secondary" data-unblock-user="${safe(item.id)}">Unblock</button></article>`).join("") : empty("No blocked users", "Accounts you block from a private chat will appear here.")}</div>`;
    featureBody.querySelectorAll("[data-unblock-user]").forEach((button) => button.addEventListener("click", async () => {
      button.disabled = true;
      try { await deleteDoc(doc(db, "user", user.uid, "blockedUsers", button.dataset.unblockUser)); featureToast("Contact unblocked"); await renderBlocked(); }
      catch (error) { console.error("Unblock failed", error); featureToast("Could not unblock this contact"); button.disabled = false; }
    }));
  }
  async function renderArchived() {
    const { user, db } = await userAndDb();
    featureBody.innerHTML = `<div class="status-empty">Loading archived chats…</div>`;
    let items = [];
    try {
      const snap = await getDocs(collection(db, "user", user.uid, "archivedChats"));
      items = snap.docs.map((item) => ({ id: item.id, ...item.data() })).filter((item) => !item.deletedAt);
    } catch (error) { featureBody.innerHTML = empty("Archive unavailable", "Could not load your archived chats. Check your connection."); return; }
    featureBody.innerHTML = `<div class="nc-hero"><div class="nc-hero-icon">${icon("archive")}</div><div><h3>Archived chats</h3><p>Archived only for your account. Restore a chat to return it to your inbox.</p></div></div>${items.length ? `<div class="nc-list">${items.map((item) => `<article class="nc-list-card"><div class="nc-avatar">${icon("chat")}</div><div class="nc-list-copy"><b>${safe(item.title || "Archived chat")}</b><p>${safe(item.lastMessage || "No preview")}</p></div><button class="nc-btn secondary" data-restore-chat="${safe(item.id)}">Restore</button></article>`).join("")}</div>` : empty("Nothing archived", "Swipe a chat left or long-press it, then choose Archive.")}`;
    featureBody.querySelectorAll("[data-restore-chat]").forEach((button) => button.addEventListener("click", async () => {
      button.disabled = true;
      try {
        await deleteDoc(doc(db, "user", user.uid, "archivedChats", button.dataset.restoreChat));
        const chatSnap = await getDoc(doc(db, "chats", button.dataset.restoreChat));
        if (chatSnap.exists()) await updateDoc(chatSnap.ref, { [`unreadCount.${user.uid}`]: Number(chatSnap.data().unreadCount?.[user.uid] || 0) });
        import("./netchat-achievements.js").then((m) => m.recordArchiveRestore(db, user.uid)).catch(() => {}); featureToast("Chat restored"); await renderArchived();
      } catch (error) { console.error(error); featureToast("Could not restore chat"); button.disabled = false; }
    }));
  }
})();


/* ---------- runtime resilience ---------- */
window.addEventListener("error", (event) => {
  console.error("NetChat runtime error:", event.error || event.message);
});
window.addEventListener("unhandledrejection", (event) => {
  const reason = event.reason;
  const name = reason?.name || "";
  const message = String(reason?.message || reason || "");

  // Firebase can reject an internal request with AbortError when a listener is
  // unsubscribed/replaced while its request is still in flight. That is a normal
  // cancellation, not a broken chat/community operation.
  if (name === "AbortError" || /signal is aborted/i.test(message)) {
    event.preventDefault();
    console.debug("NetChat: Firestore request cancelled normally.");
    return;
  }

  console.error("NetChat unhandled promise rejection:", reason);
});

/*
 * Keep a recoverable copy of the last successfully rendered chat-list data.
 * This is deliberately data-only; Firestore remains the source of truth.
 */
window.netChatCacheChatList = (items) => {
  try {
    const uid = window.netChatAuthUser?.uid;
    if (!uid || !Array.isArray(items)) return;
    localStorage.setItem(`netchat:${uid}:chat-list-cache`, JSON.stringify(items));
  } catch {}
};


// Draggable Floating Action Button
if (fabBtn) {
  let isDragging = false;
  let startX = 0;
  let startY = 0;
  let startLeft = 0;
  let startTop = 0;
  let dragMoved = false;

  const EDGE_PADDING = 8;
  const BOTTOM_NAV_SPACE = 75;
  const DRAG_THRESHOLD = 5;

  fabBtn.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;

    const rect = fabBtn.getBoundingClientRect();

    startX = event.clientX;
    startY = event.clientY;
    startLeft = rect.left;
    startTop = rect.top;

    isDragging = false;
    dragMoved = false;

    fabBtn.setPointerCapture(event.pointerId);
  });

  fabBtn.addEventListener("pointermove", (event) => {
    if (!fabBtn.hasPointerCapture(event.pointerId)) return;

    const dx = event.clientX - startX;
    const dy = event.clientY - startY;

    if (!isDragging && Math.hypot(dx, dy) < DRAG_THRESHOLD) {
      return;
    }

    isDragging = true;
    dragMoved = true;

    fabBtn.classList.add("dragging");

    const rect = fabBtn.getBoundingClientRect();

    const maxLeft = Math.max(
      EDGE_PADDING,
      window.innerWidth - rect.width - EDGE_PADDING
    );

    const maxTop = Math.max(
      EDGE_PADDING,
      window.innerHeight - rect.height - BOTTOM_NAV_SPACE
    );

    const left = Math.max(
      EDGE_PADDING,
      Math.min(startLeft + dx, maxLeft)
    );

    const top = Math.max(
      EDGE_PADDING,
      Math.min(startTop + dy, maxTop)
    );

    fabBtn.style.left = `${left}px`;
    fabBtn.style.top = `${top}px`;
    fabBtn.style.right = "auto";
    fabBtn.style.bottom = "auto";
  });

  fabBtn.addEventListener("pointerup", (event) => {
    if (fabBtn.hasPointerCapture(event.pointerId)) {
      fabBtn.releasePointerCapture(event.pointerId);
    }

    fabBtn.classList.remove("dragging");

    if (!isDragging) return;

    const rect = fabBtn.getBoundingClientRect();
    const centerX = rect.left + rect.width / 2;

    // Snap to the nearest horizontal edge.
    if (centerX < window.innerWidth / 2) {
      fabBtn.style.left = `${EDGE_PADDING}px`;
      fabBtn.style.right = "auto";
    } else {
      fabBtn.style.left = "auto";
      fabBtn.style.right = `${EDGE_PADDING}px`;
    }

    // Keep the button inside the screen.
    const maxTop = Math.max(
      EDGE_PADDING,
      window.innerHeight - rect.height - BOTTOM_NAV_SPACE
    );

    fabBtn.style.top = `${
      Math.max(EDGE_PADDING, Math.min(rect.top, maxTop))
    }px`;

    fabBtn.style.bottom = "auto";

    // Prevent dragging from opening the New Chat modal.
    fabBtn.addEventListener(
      "click",
      (clickEvent) => {
        clickEvent.preventDefault();
        clickEvent.stopImmediatePropagation();
      },
      { capture: true, once: true }
    );

    isDragging = false;
  });

  fabBtn.addEventListener("pointercancel", () => {
    fabBtn.classList.remove("dragging");
    isDragging = false;
  });
}

// Progressive Web App install support for the chat-menu "Add shortcut" action.
if (typeof window !== "undefined") {
  window.addEventListener("beforeinstallprompt", (event) => { event.preventDefault(); window.netChatDeferredInstallPrompt = event; });
  window.addEventListener("appinstalled", () => { window.netChatDeferredInstallPrompt = null; toast("NetChat installed successfully"); });
  /* NC-UPDATE-START: pick up a published update without reinstalling. The app page can stay open for days inside the
     Android WebView, so check for a new release when the app comes back, and reload (only when it is safe) once one
     is found. Login (Firebase), localStorage, IndexedDB and the offline cache are not touched by a reload. */
  if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) {
    window.addEventListener("load", () => {
      let armed = !!navigator.serviceWorker.controller; // the very first install is not an "update"
      let pending = false, lastCheck = 0, touched = false;
      const reloadOnce = () => { // never more than one automatic reload a minute
        try { if (Date.now() - Number(sessionStorage.getItem("nc_update_reload") || 0) < 60000) return; sessionStorage.setItem("nc_update_reload", String(Date.now())); } catch (_) {}
        location.reload();
      };
      const safeToReload = () => { // not during a call, and never while something is typed and unsent
        try {
          if (window.NetChatCalls?.isActive?.()) return false;
          for (const el of document.querySelectorAll("textarea, input:not([type]), input[type=text], input[type=search]")) if ((el.value || "").trim()) return false;
        } catch (_) {}
        return true;
      };
      const markPending = () => { pending = true; if (document.hidden ? safeToReload() : (!touched && safeToReload())) reloadOnce(); };
      // Ask the service worker to download anything that changed on the server. true = a newer release is now saved.
      const fetchRelease = () => new Promise((resolve) => {
        const worker = navigator.serviceWorker.controller;
        if (!worker) return resolve(false);
        const channel = new MessageChannel();
        channel.port1.onmessage = (event) => resolve(!!event.data?.changed);
        worker.postMessage({ type: "nc-refresh" }, [channel.port2]);
      });
      navigator.serviceWorker.register("./sw.js", { updateViaCache: "none" }).then((reg) => {
        navigator.serviceWorker.addEventListener("controllerchange", () => { if (!armed) { armed = true; return; } markPending(); });
        const check = (force) => {
          if (!force && Date.now() - lastCheck < 5000) return;
          lastCheck = Date.now();
          reg.update().catch(() => {});
          fetchRelease().then((changed) => { if (changed) markPending(); });
        };
        check(true); // the app opens from the saved copy, so look for a newer one straight away
        // GitHub Pages needs 1-3 minutes to publish, so after the app comes back check again a little later too.
        let later = [];
        const stopLater = () => { later.forEach(clearTimeout); later = []; };
        document.addEventListener("visibilitychange", () => {
          stopLater();
          if (document.hidden) { if (pending && safeToReload()) reloadOnce(); }
          else { touched = false; check(); later = [setTimeout(() => check(true), 45000), setTimeout(() => check(true), 120000)]; }
        });
        window.addEventListener("pointerdown", () => { touched = true; }, true);
        window.addEventListener("focus", () => check());
        window.addEventListener("online", () => check(true));
        setInterval(() => { if (!document.hidden) check(true); }, 3 * 60 * 1000);
        // Instant signal: Firestore appConfig/web {version}. Change "version" in the Firebase console after a deploy and
        // every open app (signed in) hears about it within seconds. Ignored quietly if the document or rule is missing.
        try {
          let remote = null, stop = null;
          onAuthStateChanged(auth, (u) => {
            if (!u || stop) return;
            stop = onSnapshot(doc(getFirestore(app), "appConfig", "web"), (snap) => {
              if (snap.metadata.fromCache) return;
              const v = snap.exists() ? String(snap.data().version ?? "") : "";
              if (remote === null) { remote = v; return; }
              if (v === remote) return;
              remote = v;
              touched = false; // you asked for this update, so earlier taps must not hold it back
              check(true);
              setTimeout(() => check(true), 45000); // in case GitHub is still publishing
            }, () => { stop = null; });
          });
        } catch (_) {}
      }).catch(error => console.warn("NetChat service worker registration failed:", error));
    });
  }
  /* NC-UPDATE-END */
}

/* ---- bridge for chat-menu.js ---- */
window.NX = window.NX || {};
Object.assign(window.NX, {
  db: window.netChatDB || (typeof db !== "undefined" ? db : null),
  getUser: () => (typeof user !== "undefined" ? user : null),
  userAndDb: (typeof userAndDb !== "undefined") ? userAndDb : null,
  toast: (typeof featureToast !== "undefined") ? featureToast : null,
  openChat: (typeof openChat !== "undefined") ? openChat : null,
  fns: {
    getDoc, setDoc, addDoc, updateDoc, deleteDoc, onSnapshot, doc, collection, getDocs,
    serverTimestamp, increment, arrayUnion, arrayRemove, deleteField
  }
});
Object.defineProperty(window.NX, "activeChatId", {
  get: () => (typeof activeConversationId !== "undefined" ? activeConversationId : null)
});

// Clear a chat-list preview as soon as its disappearing timer runs out, without waiting for another change.
setInterval(() => {
  document.querySelectorAll("[data-expires]").forEach((card) => {
    if (Number(card.dataset.expires) > Date.now()) return;
    const preview = card.querySelector(".chat-info p");
    if (preview) preview.textContent = "No messages yet";
    delete card.dataset.expires;
  });
}, 3000);

// Members are added one at a time so the server can check each person's "who can add me" choice and blocks.
window.netChatAddMembers = async (groupRef, ids) => {
  let refused = 0;
  for (const id of ids) {
    try { await updateDoc(groupRef, { participants: arrayUnion(id), [`unreadCount.${id}`]: 0 }); }
    catch (error) { if (error.code !== "permission-denied") throw error; refused += 1; }
  }
  return refused;
};

/* NC-VIDEO-POSTER: stop Android WebView drawing its grey "play" picture on videos that have no poster.
   Cloudinary videos get a real first-frame thumbnail; anything else gets a blank (transparent) one. */
(() => {
  const BLANK = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
  const posterFor = (src) => {
    const url = String(src || "").split(/[?#]/)[0];
    if (!/^https:\/\/res\.cloudinary\.com\/.+\/video\/upload\//.test(url)) return BLANK;
    return url.replace("/video/upload/", "/video/upload/so_0,w_480,c_limit,q_auto/").replace(/(\.[a-z0-9]+)?$/i, ".jpg");
  };
  const fix = (v) => {
    if (v.hasAttribute("poster") && !v.dataset.ncPoster) return; // keep a poster set elsewhere
    const next = posterFor(v.getAttribute("src"));
    v.dataset.ncPoster = "1";
    if (v.getAttribute("poster") !== next) v.setAttribute("poster", next);
  };
  const scan = (node) => {
    if (node.nodeName === "VIDEO") fix(node);
    node.querySelectorAll?.("video").forEach(fix);
  };
  new MutationObserver((list) => list.forEach((m) => (m.type === "attributes" ? scan(m.target) : m.addedNodes.forEach(scan))))
    .observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["src"] });
  scan(document.documentElement);
})();
