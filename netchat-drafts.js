/* NetChat — message drafts: unsent text stays with its chat (on this phone) and shows as "Draft:" in the list. */
const input = document.getElementById("messageInput"), chat = document.getElementById("chatScreen"), list = document.getElementById("chatList");
const key = (id) => `nc:draft:${window.netChatAuthUser?.uid}:${id}`;
const read = (id) => { try { return localStorage.getItem(key(id)) || ""; } catch { return ""; } };
let openId = "", restoring = false;

function paint() {
  list?.querySelectorAll(".chat-card[data-conversation-id]").forEach((card) => {
    const last = card.querySelector(".chat-info > p:not(.nc-draft)"); if (!last) return;
    const text = read(card.dataset.conversationId).replace(/\s+/g, " ").trim();
    let line = card.querySelector(".nc-draft");
    card.classList.toggle("has-draft", !!text);
    if (!text) return line?.remove();
    if (!line) { line = document.createElement("p"); line.className = "nc-draft"; line.append(document.createElement("b"), document.createElement("span")); line.firstChild.textContent = "Draft:"; last.after(line); }
    if (line.lastChild.textContent !== text) line.lastChild.textContent = text; // only on change, so the observer settles
  });
}
function save() {
  if (restoring || !openId || !window.netChatAuthUser || document.body.classList.contains("vera-mode")) return;
  try { input.value.trim() ? localStorage.setItem(key(openId), input.value) : localStorage.removeItem(key(openId)); } catch { /* storage full or blocked */ }
  paint();
}

if (input && chat) {
  // Sending clears the box from code, which fires no "input" event, so watch the value itself too.
  const native = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
  Object.defineProperty(input, "value", { configurable: true, get() { return native.get.call(this); }, set(v) { native.set.call(this, v); save(); } });
  input.addEventListener("input", save);
  new MutationObserver(() => {
    openId = chat.dataset.conversationId || "";
    restoring = window.ncRestoring = true; // restoring must not show "typing..." to the other person
    input.value = read(openId);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    restoring = window.ncRestoring = false;
  }).observe(chat, { attributes: true, attributeFilter: ["data-conversation-id"] });
}
if (list) new MutationObserver(paint).observe(list, { childList: true, subtree: true });
paint();
