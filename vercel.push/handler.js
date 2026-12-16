/*
 * HTTP wrapper for the NetChat push service on Vercel (Node serverless runtime).
 * Kept free of firebase-admin imports so it can be tested without network access.
 * The caller's Firebase ID token travels in the JSON body (no cookies), same as the Netlify version.
 */
const MAX_BODY = 16 * 1024;

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Cache-Control', 'no-store');
}
function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

export function makeHandler({ getService, isConfigured }) {
  return async function handler(req, res) {
    setCors(res);
    if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
    if (req.method === 'GET') return send(res, 200, { ok: true, service: 'push', host: 'vercel', configured: isConfigured() });
    if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed.' });

    let body = req.body;
    try {
      if (Buffer.isBuffer(body)) body = body.toString('utf8');
      if (typeof body === 'string') {
        if (body.length > MAX_BODY) return send(res, 413, { error: 'Request too large.' });
        body = JSON.parse(body || '{}');
      }
    } catch (_) { return send(res, 400, { error: 'Invalid JSON.' }); }
    if (!body || typeof body !== 'object') return send(res, 400, { error: 'Invalid request.' });
    if (JSON.stringify(body).length > MAX_BODY) return send(res, 413, { error: 'Request too large.' });

    let svc;
    try { svc = getService(); }
    catch (e) {
      console.error('[push] configuration error:', e && e.message);
      return send(res, 500, { error: 'Push service is not configured.' });
    }
    const { status, json } = await svc.handle(body);
    return send(res, status, json);
  };
}
