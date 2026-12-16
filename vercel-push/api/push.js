/*
 * NetChat push endpoint on Vercel:  POST https://<your-project>.vercel.app/api/push
 *   { action: "register" | "unregister" | "notify", ... }   (see push-lib/core.mjs)
 *
 * Environment variable (Vercel project settings, never in the repo or the APK):
 *   FIREBASE_SERVICE_ACCOUNT_JSON   the full service-account key JSON for Firebase project example-48a2b
 *   (or instead: FIREBASE_PROJECT_ID + FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY)
 */
import { initializeApp, getApps, cert } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';
import { createPushService } from '../push-lib/core.mjs';
import { makeHandler } from '../handler.js';

const PROJECT_ID = 'example-48a2b';

function readServiceAccount() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (raw) return JSON.parse(raw);
  const { FIREBASE_PROJECT_ID: project_id, FIREBASE_CLIENT_EMAIL: client_email, FIREBASE_PRIVATE_KEY: private_key } = process.env;
  if (project_id && client_email && private_key) return { project_id, client_email, private_key };
  throw new Error('Firebase service-account credentials are not set.');
}

const isConfigured = () => Boolean(
  process.env.FIREBASE_SERVICE_ACCOUNT_JSON ||
  (process.env.FIREBASE_PROJECT_ID && process.env.FIREBASE_CLIENT_EMAIL && process.env.FIREBASE_PRIVATE_KEY)
);

let service = null;
function getService() {
  if (service) return service;
  const account = readServiceAccount();
  if (account.project_id !== PROJECT_ID) throw new Error('Service account belongs to a different Firebase project.');
  if (typeof account.private_key === 'string') account.private_key = account.private_key.replace(/\\n/g, '\n');
  const app = getApps()[0] || initializeApp({ credential: cert(account) });
  service = createPushService({
    auth: getAuth(app),
    db: getFirestore(app),
    messaging: getMessaging(app),
    log: (...a) => console.error('[push]', ...a)
  });
  return service;
}

export default makeHandler({ getService, isConfigured });
