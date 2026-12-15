/*
 * NetChat push endpoint:  POST /.netlify/functions/push
 *   { action: "register" | "unregister" | "notify", ... }   (see push-lib/core.mjs)
 *
 * Required Netlify environment variable (server-side only, never in the app or the repo):
 *   FIREBASE_SERVICE_ACCOUNT_JSON   the full service-account key JSON for Firebase project example-48a2b
 *   (or, instead: FIREBASE_PROJECT_ID + FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY)
 *
 * The caller's Firebase ID token is sent in the JSON body (not a cookie), so a wildcard CORS origin gives an
 * attacker nothing without a valid token; this is the same CORS pattern vera.mjs already uses.
 */
import { initializeApp, getApps, cert } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';
import { createPushService } from './push-lib/core.mjs';

const PROJECT_ID = 'example-48a2b';
const MAX_BODY = 16 * 1024;

function cors() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Cache-Control': 'no-store'
  };
}
function reply(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors() }
  });
}

let service = null;
function readServiceAccount() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (raw) return JSON.parse(raw);
  // Alternative for hosts with small environment-variable limits: three separate variables.
  const { FIREBASE_PROJECT_ID: project_id, FIREBASE_CLIENT_EMAIL: client_email, FIREBASE_PRIVATE_KEY: private_key } = process.env;
  if (project_id && client_email && private_key) return { project_id, client_email, private_key };
  throw new Error('Firebase service-account credentials are not set.');
}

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

export default async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors() });
  if (req.method === 'GET') {
    return reply(200, { ok: true, service: 'push', configured: Boolean(process.env.FIREBASE_SERVICE_ACCOUNT_JSON || (process.env.FIREBASE_PROJECT_ID && process.env.FIREBASE_CLIENT_EMAIL && process.env.FIREBASE_PRIVATE_KEY)) });
  }
  if (req.method !== 'POST') return reply(405, { error: 'Method not allowed.' });

  let text;
  try { text = await req.text(); } catch (_) { return reply(400, { error: 'Invalid request.' }); }
  if (text.length > MAX_BODY) return reply(413, { error: 'Request too large.' });
  let body;
  try { body = JSON.parse(text || '{}'); } catch (_) { return reply(400, { error: 'Invalid JSON.' }); }

  let svc;
  try { svc = getService(); }
  catch (e) {
    console.error('[push] configuration error:', e && e.message);
    return reply(500, { error: 'Push service is not configured.' });
  }
  const { status, json } = await svc.handle(body);
  return reply(status, json);
};
