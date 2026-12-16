import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeHandler } from '../../vercel-push/handler.js';

const fakeRes = () => {
  const r = { headers: {}, statusCode: 0, body: '', ended: false,
    setHeader(k, v) { r.headers[k] = v; }, end(b) { r.body = b || ''; r.ended = true; } };
  return r;
};
const run = async (h, req) => { const res = fakeRes(); await h(req, res); return res; };
const ok = { getService: () => ({ handle: async (b) => ({ status: 200, json: { echoed: b.action } }) }), isConfigured: () => true };

test('Vercel copy of the push logic is byte-identical to the tested Netlify copy', () => {
  assert.equal(readFileSync('vercel-push/push-lib/core.mjs', 'utf8'), readFileSync('netlify/functions/push-lib/core.mjs', 'utf8'));
});
test('OPTIONS preflight, GET health and wrong method', async () => {
  const h = makeHandler(ok);
  const o = await run(h, { method: 'OPTIONS' });
  assert.equal(o.statusCode, 204); assert.equal(o.headers['Access-Control-Allow-Origin'], '*');
  const g = await run(h, { method: 'GET' });
  assert.deepEqual(JSON.parse(g.body), { ok: true, service: 'push', host: 'vercel', configured: true });
  assert.equal((await run(h, { method: 'PUT' })).statusCode, 405);
});
test('POST body as object or string is passed to the service', async () => {
  const h = makeHandler(ok);
  assert.equal(JSON.parse((await run(h, { method: 'POST', body: { action: 'notify' } })).body).echoed, 'notify');
  assert.equal(JSON.parse((await run(h, { method: 'POST', body: '{"action":"register"}' })).body).echoed, 'register');
});
test('bad JSON, oversized body and missing config are rejected safely', async () => {
  const h = makeHandler(ok);
  assert.equal((await run(h, { method: 'POST', body: '{nope' })).statusCode, 400);
  assert.equal((await run(h, { method: 'POST', body: { x: 'a'.repeat(20000) } })).statusCode, 413);
  const broken = makeHandler({ getService: () => { throw new Error('secret detail'); }, isConfigured: () => false });
  const r = await run(broken, { method: 'POST', body: { action: 'notify' } });
  assert.equal(r.statusCode, 500); assert.ok(!r.body.includes('secret detail'));
});
