// Runs calls-worker/worker.js locally. Firestore REST reads are answered by the test's in-memory store.
import http from "node:http";
import worker from "../../calls-worker/worker.js";
const real = globalThis.fetch;
globalThis.fetch = (url, init) => {
  const m = String(url).match(/^https:\/\/firestore\.googleapis\.com\/v1\/projects\/[^/]+\/databases\/\(default\)\/documents\/(.+)$/);
  return real(m ? "http://127.0.0.1:8788/" + m[1] : url, init);
};
const env = { LIVEKIT_URL: "ws://127.0.0.1:7880", LIVEKIT_API_KEY: "devkey", LIVEKIT_API_SECRET: "secret", ALLOWED_ORIGINS: "http://localhost" };
http.createServer(async (req, res) => {
  const chunks = []; for await (const c of req) chunks.push(c);
  const out = await worker.fetch(new Request("http://w" + req.url, { method: req.method, headers: req.headers, body: ["GET", "HEAD", "OPTIONS"].includes(req.method) ? undefined : Buffer.concat(chunks) }), env);
  res.writeHead(out.status, Object.fromEntries(out.headers)); res.end(Buffer.from(await out.arrayBuffer()));
}).listen(8787);
