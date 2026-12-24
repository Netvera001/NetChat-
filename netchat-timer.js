// Disappearing messages, WhatsApp style: ONE timer per chat, shared by everyone in it.
// Only messages sent after it is switched on get an expiry time (expiresAt), stamped when they are sent.
import { doc, getDoc, getDocs, addDoc, updateDoc, collection, query, where, serverTimestamp } from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";

const me = () => window.netChatAuthUser?.uid;
const db = () => window.netChatDB;
const CHOICES = [[86400, "24 hours"], [604800, "7 days"], [7776000, "90 days"], [60, "1 minute (test)"], [0, "Off"]];
const label = (s) => ({ 60: "1 minute", 86400: "24 hours", 604800: "7 days", 7776000: "90 days" })[s] || "Off";
const secondsOf = (chat) => Number(chat?.disappearingSeconds || 0);
const myDefault = () => Number(window.netChatUserData?.privacy?.defaultTimer?.seconds || 0);
const isGroup = (chat) => chat?.isGroup === true || chat?.type === "group";
const BADGE = '<span class="material-symbols-outlined nc-timer" aria-label="Disappearing messages on">timer</span>';

// Fields a brand-new private chat starts with, from the creator's default timer.
window.netChatNewChatTimer = () => {
  const s = myDefault(), since = Date.now();
  return s ? { disappearingSeconds: s, disappearingSince: since, disappearingDefaultSince: since, disappearingDefaultBy: me() } : {};
};
window.netChatExpiry = (chat) => secondsOf(chat) ? { expiresAt: new Date((window.NCMsg?.serverNow?.() ?? Date.now()) + secondsOf(chat) * 1000) } : {};

window.netChatTimerBadge = (card, chat) => {
  const img = card.querySelector("img");
  if (!img || !secondsOf(chat)) return;
  const wrap = document.createElement("span");
  wrap.className = "nc-av";
  img.replaceWith(wrap);
  wrap.append(img);
  wrap.insertAdjacentHTML("beforeend", BADGE);
};

// The notice sits at the top of the conversation; the list is redrawn often, so it is put back each time.
let wanted = null, watched = null, current = [null, null, ""];
function place() {
  const body = document.getElementById("chatMessagesBody");
  if (!body) return;
  if (!watched) { watched = new MutationObserver(() => { if (wanted && !wanted.isConnected) body.prepend(wanted); }); watched.observe(body, { childList: true }); }
  if (wanted && !wanted.isConnected) body.prepend(wanted);
}
window.netChatPaintChat = (chat, peer, peerName) => {
  current = [chat, peer, peerName];
  const holder = document.querySelector("#chatHeaderUser .chat-avatar-wrapper");
  holder?.querySelector(".nc-timer")?.remove();
  const s = chat ? secondsOf(chat) : (peer ? myDefault() : 0);
  if (holder && s) holder.insertAdjacentHTML("beforeend", BADGE);
  wanted?.remove();
  wanted = null;
  if (!s) return;
  const byDefault = chat ? chat.disappearingDefaultBy && chat.disappearingSince === chat.disappearingDefaultSince : true;
  const who = !byDefault ? "" : (chat && chat.disappearingDefaultBy !== me() ? `${peerName || "This contact"} uses` : "You use");
  wanted = document.createElement("button");
  wanted.type = "button";
  wanted.id = "ncTimerNote";
  wanted.innerHTML = '<span class="material-symbols-outlined">timer</span><span></span>';
  wanted.lastChild.textContent = who
    ? `${who} a default timer for disappearing messages in new chats. New messages will disappear from this chat ${label(s)} after they're sent. Tap to change.`
    : `Disappearing messages are on. New messages will disappear from this chat ${label(s)} after they're sent. Tap to change.`;
  const chatId = window.netChatActiveChatDocId;
  wanted.onclick = () => (chat ? window.netChatOpenTimer(chatId) : openDefault());
  place();
};

async function setChatTimer(chatId, seconds) {
  const ref = doc(db(), "chats", chatId);
  await updateDoc(ref, { disappearingSeconds: seconds, disappearingSince: Date.now() });
  const name = window.netChatUserData?.userFullname || "Someone";
  await addDoc(collection(ref, "messages"), {
    senderId: me(), type: "system", status: "sent", timestamp: serverTimestamp(),
    text: seconds ? `${name} turned on disappearing messages. New messages will disappear ${label(seconds)} after they're sent.` : `${name} turned off disappearing messages.`,
  });
}

function sheet(title, note, chosen, extra, onSave) {
  document.getElementById("ncTimerSheet")?.remove();
  const el = document.createElement("div");
  el.id = "ncTimerSheet";
  el.innerHTML = `<form><span class="material-symbols-outlined nc-hero">timer</span><h3></h3><p></p>
    ${CHOICES.map(([s, t]) => `<label><span>${t}</span><input type="radio" name="s" value="${s}"${s === chosen ? " checked" : ""}></label>`).join("")}
    ${extra}<p class="nc-err" role="alert"></p>
    <div><button type="button" data-x>Cancel</button><button type="submit">Save</button></div></form>`;
  el.querySelector("h3").textContent = title;
  el.querySelector("p").textContent = note;
  document.body.append(el);
  el.addEventListener("click", (e) => { if (e.target === el || e.target.closest("[data-x]")) el.remove(); });
  el.querySelector("form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.target, button = form.querySelector('[type="submit"]'), error = form.querySelector(".nc-err");
    if (!navigator.onLine) { error.textContent = "Connect to the internet to change this."; return; }
    button.disabled = true;
    try { await onSave(Number(new FormData(form).get("s")), form); el.remove(); }
    catch (problem) {
      console.warn("Timer not saved:", problem);
      error.textContent = problem.code === "permission-denied" ? "Not allowed. In groups only admins can change this; also check the new rules are published." : "Could not save. Please try again.";
      button.disabled = false;
    }
  });
  return el;
}

window.netChatOpenTimer = async (chatId) => {
  if (!chatId) return;
  const snap = await getDoc(doc(db(), "chats", chatId)).catch(() => null);
  if (!snap?.exists()) { window.toast?.("Send a message first, then set the timer."); return openDefault(); }
  const now = secondsOf(snap.data());
  sheet("Disappearing messages", "New messages will disappear for everyone in this chat after the time you choose. Messages already sent are not affected.", now, "",
    async (s) => { if (s !== now) await setChatTimer(chatId, s); });
};

async function openDefault() {
  const el = sheet("Default message timer", "New chats you start will use this timer. You can also apply it to existing chats below.", myDefault(),
    '<details><summary>Also apply to existing chats</summary><div class="nc-chats">Loading…</div></details>',
    async (s, form) => {
      await updateDoc(doc(db(), "user", me()), { "privacy.defaultTimer": { seconds: s } });
      const data = window.netChatUserData;
      window.netChatUserData = { ...data, privacy: { ...data?.privacy, defaultTimer: { seconds: s } } };
      for (const box of form.querySelectorAll('[name="chat"]:checked')) await setChatTimer(box.value, s);
      window.netChatPaintChat(...current);
    });
  const list = el.querySelector(".nc-chats");
  try {
    const chats = await getDocs(query(collection(db(), "chats"), where("participants", "array-contains", me())));
    const rows = await Promise.all(chats.docs.filter((d) => !isGroup(d.data())).map(async (d) => {
      const other = d.data().participants.find((p) => p !== me());
      const name = await getDoc(doc(db(), "user", other)).then((u) => u.data()?.userFullname).catch(() => null);
      const row = document.createElement("label");
      row.innerHTML = '<span></span><input type="checkbox" name="chat">';
      row.firstChild.textContent = name || "NetChat user";
      row.lastChild.value = d.id;
      return row;
    }));
    list.replaceChildren(...rows);
    if (!rows.length) list.textContent = "No existing chats.";
  } catch (_) { list.textContent = "Could not load your chats."; }
}
document.addEventListener("click", (e) => { if (e.target.closest("#defaultTimerRow")) openDefault(); });
