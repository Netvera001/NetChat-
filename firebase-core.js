/*
 * NetChat — shared Firebase core.
 *
 * ONE place for the Firebase web configuration and initialisation. auth.js,
 * reset-password.js and script.js all import from here, so there is exactly one
 * Firebase app per page and no second, possibly inconsistent, configuration.
 *
 * NOTE: a Firebase *web* apiKey is an identifier, not a secret. It is safe to ship in
 * client code. Real protection comes from Firebase Security Rules and (optionally)
 * HTTP-referrer restrictions on the key in Google Cloud Console (see the setup guide).
 */
import { initializeApp, getApps, getApp } from "https://www.gstatic.com/firebasejs/12.19.0/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/12.19.0/firebase-auth.js";

export const firebaseConfig = {
  apiKey: "AIzaSyCbwcl2SX_oogemIA4Z9pdZmhBAPXQDzA4",
  authDomain: "example-48a2b.firebaseapp.com",
  projectId: "example-48a2b",
  storageBucket: "example-48a2b.firebasestorage.app",
  messagingSenderId: "242187342146",
  appId: "1:242187342146:web:2c9861750c9a69d45bb8db",
  measurementId: "G-K4BJ5VLEFS"
};

export const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
export const auth = getAuth(app);

/* ---------- password policy (used by sign-up AND the reset page) ---------- */
export const PASSWORD_MIN_LENGTH = 8;

/** Returns a list of human-readable problems; an empty list means the password is acceptable. */
export function passwordProblems(pw) {
  const problems = [];
  if (!pw || pw.length < PASSWORD_MIN_LENGTH) problems.push(`at least ${PASSWORD_MIN_LENGTH} characters`);
  if (!/[A-Za-z]/.test(pw || "")) problems.push("a letter");
  if (!/\d/.test(pw || "")) problems.push("a number");
  return problems;
}

export function passwordStrength(pw) {
  let s = 0;
  if (pw.length >= 8) s++;
  if (/[A-Z]/.test(pw) && /[a-z]/.test(pw)) s++;
  if (/\d/.test(pw)) s++;
  if (/[^A-Za-z0-9]/.test(pw)) s++;
  return s;
}

/* ---------- error messages ---------- */
/**
 * Turns a Firebase (or Firestore / network) error into a specific, user-facing message.
 * context: 'signup' | 'login' | 'resend' | 'reset' | 'action' | 'profile'
 */
export function describeAuthError(error, context = "general") {
  const code = (error && error.code) || "";
  if (code === "auth/network-request-failed" || (typeof navigator !== "undefined" && navigator.onLine === false)) {
    return "Network connection failed. Check your internet and try again.";
  }
  switch (code) {
    case "auth/email-already-in-use": return "This email is already registered. Please log in.";
    case "auth/invalid-email": return "This email address is not valid. Check it and try again.";
    case "auth/missing-email": return "Enter your email address first.";
    case "auth/weak-password": return "This password is too weak. Use at least 8 characters including a letter and a number.";
    case "auth/user-not-found": return "No account exists with this email address.";
    case "auth/wrong-password": return "Incorrect password.";
    // Firebase merges "no such user" and "wrong password" into this code when
    // email-enumeration protection is on (the default for newer projects).
    case "auth/invalid-credential":
    case "auth/invalid-login-credentials":
      return context === "login" ? "Incorrect email or password." : "The supplied credentials are not valid.";
    case "auth/user-disabled": return "This account has been disabled. Contact NetChat support.";
    case "auth/too-many-requests":
      return context === "resend"
        ? "Too many verification emails were requested. Please wait a few minutes and try again."
        : "Too many attempts. Please wait a few minutes before trying again, or reset your password.";
    case "auth/quota-exceeded": return "NetChat's email sending limit has been reached. Please try again later.";
    case "auth/operation-not-allowed": return "Email/password sign-in is turned off in Firebase Authentication. Contact the NetChat administrator.";
    case "auth/expired-action-code": return "This link has expired. Request a new one from NetChat.";
    case "auth/invalid-action-code": return "This link is invalid or has already been used.";
    case "auth/requires-recent-login":
    case "auth/user-token-expired":
    case "auth/id-token-expired":
      return "Your session has expired. Please log in again.";
    case "auth/unauthorized-continue-uri":
    case "auth/invalid-continue-uri":
    case "auth/missing-continue-uri":
      return "This NetChat web address is not authorized in Firebase. Add it under Authentication → Settings → Authorized domains.";
    case "permission-denied":
    case "firestore/permission-denied":
      return "NetChat could not save your profile because the database security rules rejected the request. Make sure the latest firestore.rules are published.";
    case "unavailable":
    case "firestore/unavailable":
      return "NetChat's database is unreachable right now. Check your internet and try again.";
    default:
      return code
        ? `Unexpected error (${code}). Please try again.`
        : `${(error && error.message) || "Unexpected error"}. Please try again.`;
  }
}

export function isNetworkError(error) {
  const code = (error && error.code) || "";
  return code === "auth/network-request-failed" || code === "unavailable" || code === "firestore/unavailable" ||
    (typeof navigator !== "undefined" && navigator.onLine === false);
}

/**
 * Firebase adds ?continueUrl=… to email links. Never follow it blindly (open-redirect risk):
 * accept only same-origin URLs that point at auth.html.
 */
export function safeContinueUrl(raw, fallback = "auth.html") {
  try {
    if (!raw) return fallback;
    const u = new URL(raw, location.href);
    if (u.origin !== location.origin) return fallback;
    if (!u.pathname.endsWith("/auth.html")) return fallback;
    return u.href;
  } catch (_) {
    return fallback;
  }
}
