import {
  doc,
  getDoc,
  addDoc,
  collection,
  query,
  where,
  limit,
  getDocs,
  serverTimestamp,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { ADMIN_CONFIG } from "./admin-config.js";

const VALID_CATEGORIES = [
  "account",
  "messaging",
  "groups",
  "privacy",
  "media",
  "notifications",
  "calls",
  "other",
];

/**
 * Submits a support or problem request to /supportRequests matching your exact rules.
 * Never claims success when Firestore rejects; returns clear user-facing copy.
 */
export async function submitSupportTicket(db, authUser, payload = {}) {
  if (!authUser || !authUser.uid) {
    return {
      ok: false,
      userMessage: "Your support request could not be submitted right now. Please try again later.",
    };
  }

  if (authUser.emailVerified === false) {
    return {
      ok: false,
      userMessage: "Your support request could not be submitted right now. Please try again later.",
    };
  }

  const subject = String(payload.subject || "").trim();
  const description = String(payload.description || "").trim();
  const kind = payload.kind === "problem" ? "problem" : "support";
  const rawCategory = String(payload.category || "other").toLowerCase().trim();
  const category = VALID_CATEGORIES.includes(rawCategory) ? rawCategory : "other";

  if (subject.length < 3 || subject.length > 120 || description.length < 10 || description.length > 2000) {
    return {
      ok: false,
      userMessage: "Your support request could not be submitted right now. Please try again later.",
    };
  }

  try {
    const docRef = await addDoc(collection(db, ADMIN_CONFIG.collections.supportTickets), {
      uid: authUser.uid,
      kind,
      subject,
      category,
      description,
      appVersion: String(payload.appVersion || window.NETCHAT_VERSION || "web").slice(0, 20),
      userAgent: String(navigator.userAgent || "").slice(0, 300),
      status: "open",
      createdAt: serverTimestamp(),
    });

    await addDoc(collection(db, ADMIN_CONFIG.collections.adminNotifications), {
      type: "support_new",
      title: kind === "problem" ? "New Problem Report" : "New Support Request",
      message: subject,
      targetPath: "support",
      severity: "info",
      readBy: [],
      createdAt: serverTimestamp(),
    }).catch(() => {});

    return {
      ok: true,
      id: docRef.id,
      userMessage: "Your support request has been received. Our support team will review it.",
    };
  } catch (err) {
    console.error("Support ticket write failed:", err.code || err.message);
    return {
      ok: false,
      userMessage: "Your support request could not be submitted right now. Please try again later.",
    };
  }
}

export async function getUserTicketReplies(db, userId, ticketId) {
  const q = query(
    collection(db, ADMIN_CONFIG.collections.supportReplies),
    where("ticketId", "==", ticketId),
    where("ticketOwnerId", "==", userId),
    where("isInternal", "==", false),
    limit(30)
  );
  const snap = await getDocs(q);
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

export async function getUserOfficialMessages(db, userId) {
  const q = query(
    collection(db, ADMIN_CONFIG.collections.officialMessages),
    where("recipientUid", "==", userId),
    limit(30)
  );
  const snap = await getDocs(q);
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

export async function checkUserAccountRestriction(db, userId) {
  const snap = await getDoc(doc(db, ADMIN_CONFIG.collections.users, userId));
  if (!snap.exists()) return { restricted: false, status: "active" };
  const data = snap.data();
  const status = data.accountStatus || "active";

  if (status === "banned") {
    return {
      restricted: true,
      status: "banned",
      reason: data.restrictionReason || "Your account has been permanently restricted in NetChat.",
    };
  }

  if (status === "suspended") {
    const until = data.restrictionUntil?.toDate ? data.restrictionUntil.toDate() : null;
    if (until && until.getTime() <= Date.now()) {
      return { restricted: false, status: "active", expiredSuspension: true };
    }
    return {
      restricted: true,
      status: "suspended",
      reason: data.restrictionReason || "Your account is temporarily suspended.",
      until,
    };
  }

  return { restricted: false, status: "active" };
}
