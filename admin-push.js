/* Admin console -> phone alerts for NetChat system messages.
   After an admin action writes an item to a person's systemInbox (broadcast, warning, support reply, verification notice ...),
   this asks the NetChat push server to alert that person's phone. The server reads the title/text from Firestore itself;
   nothing typed here is ever trusted, so this can only announce items that really exist. Best-effort: a failure never
   affects the admin action, the item is already saved and shows in the app. */
import { auth } from "./firebase-core.js";

const ENDPOINT = window.NETCHAT_PUSH_API_URL || "https://netchat-vercel-push-f2ir.vercel.app/api/push";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function post(items) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const user = auth.currentUser; if (!user) return;
      const idToken = await user.getIdToken();
      const res = await fetch(ENDPOINT, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "notifySystem", idToken, items }) });
      if (res.ok || (res.status < 500 && res.status !== 404)) return;
    } catch { /* offline / server asleep: retry */ }
    await sleep(1500 * (attempt + 1));
  }
}

/** items: [{ uid, id }] - uid = who received it, id = the systemInbox item id. */
export async function notifySystem(items) {
  const list = (items || []).filter((x) => x && x.uid && x.id);
  for (let i = 0; i < list.length; i += 100) await post(list.slice(i, i + 100).map((x) => ({ uid: String(x.uid), id: String(x.id) })));
}

/* For code that adds notices to a batch it commits later: queue them, then alert shortly after the commit. */
let queue = [], timer = null;
export function queueSystemPush(uid, id) {
  if (!uid || !id) return;
  queue.push({ uid, id });
  clearTimeout(timer);
  timer = setTimeout(() => { const q = queue; queue = []; notifySystem(q).catch(() => {}); }, 4000);
}
