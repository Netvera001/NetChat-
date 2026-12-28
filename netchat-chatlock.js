/* NetChat Chat Lock: device-only privacy lock. No link to admin permissions. */
import { doc, updateDoc, serverTimestamp } from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";

const uid = () => window.netChatAuthUser?.uid;
const load = () => ({ ids: [], hidden: false, ...JSON.parse(localStorage.getItem("nc:lock:" + uid()) || "{}") });
const save = (s) => { localStorage.setItem("nc:lock:" + uid(), JSON.stringify(s)); sync(); };
const isLocked = (id) => !!uid() && load().ids.includes(id);
const chars = (v) => [...new Intl.Segmenter().segment(v)].length;
let unlocked = false, revealed = false, hiddenAt = 0, returnToList = false;
// Back from a chat opened in Locked chats returns to Locked chats.
/* Small Undo bar. */
let bar, barTimer;
function undoBar(message, undo) {
  bar?.remove(); clearTimeout(barTimer);
  bar = el("div", "nxup-toast show ncl-toast");
  bar.append(el("span", "", message), button("", "Undo", () => { bar.remove(); undo(); }));
  document.body.append(bar); barTimer = setTimeout(() => bar.remove(), 5000);
}
function setLock(id, on) { const s = load(), ids = s.ids.filter((x) => x !== id); save({ ...s, ids: on ? [...ids, id] : ids }); }
function change(id, on, refresh) {
  setLock(id, on); refresh?.(); if (!on) returnToList = false;
  undoBar(on ? "Chat locked" : "Chat unlocked", () => { setLock(id, !on); refresh?.(); });
}
window.addEventListener("netchat:chat-closed", () => { if (returnToList) { returnToList = false; list(); } });

/* ---------- hashing ---------- */
const b64 = (a) => btoa(String.fromCharCode(...new Uint8Array(a)));
async function hash(value, salt = b64(crypto.getRandomValues(new Uint8Array(16)))) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(value.normalize()), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", iterations: 310000, salt: new TextEncoder().encode(salt) }, key, 256);
  return { salt, hash: b64(bits) };
}
const matches = async (value, saved) => !!saved && (await hash(value, saved.salt)).hash === saved.hash;

/* ---------- fingerprint (BiometricBridge.kt) ---------- */
const canBio = () => !!window.NetChatBio?.unlock;
const bio = () => new Promise((done) => {
  window.ncLockBio = (r) => done(r);
  window.NetChatBio.unlock();
});

/* ---------- screens ---------- */
const el = (tag, cls = "", text = "") => Object.assign(document.createElement(tag), { className: cls, textContent: text });
const icon = (name) => el("span", "material-symbols-outlined", name);
const button = (cls, text, fn) => { const b = el("button", cls, text); b.type = "button"; b.onclick = fn; return b; };
let root, onClose;
function close() { root?.remove(); root = null; const f = onClose; onClose = null; f?.(); }
function screen(title, { sheet = false, menu, back: goTo } = {}) {
  if (!root) document.body.append(root = el("div"));
  const inner = goTo ? "1" : "";
  root.className = "ncl" + (sheet ? " ncl-sheet" : "");
  const panel = el("div", "ncl-panel"), head = el("header"), body = el("main");
  const back = button("ncl-icon ncl-back", "", goTo || close); back.append(icon(sheet ? "close" : "arrow_back")); back.ariaLabel = "Back"; back.dataset.inner = inner;
  head.append(back, el("h2", "", title));
  if (menu) { const m = button("ncl-icon", "", menu); m.append(icon("more_vert")); m.ariaLabel = "Chat lock settings"; head.append(m); }
  panel.append(head, body); root.replaceChildren(panel);
  return body;
}
function hero(body, name, title, text) {
  const art = el("div", "ncl-hero"); art.append(icon(name));
  body.append(art, el("h3", "", title), el("p", "", text));
}
function field(body, label, type = "text") {
  const wrap = el("label", "ncl-field"), input = el("input"), error = el("p", "ncl-error");
  Object.assign(input, { type, autocomplete: "off", spellcheck: false });
  wrap.append(el("span", "", label), input); body.append(wrap, error);
  return { input, error };
}

/* Enter a new value twice. Resolves null if the screen is closed. */
function create(title, label, help, type) {
  return new Promise((done) => {
    let first = "";
    const step = () => {
      const body = screen(first ? "Confirm " + label.toLowerCase() : title, { back: first ? () => { first = ""; step(); } : undefined });
      body.append(el("p", "", first ? "Enter it again to confirm." : help));
      const { input, error } = field(body, label, type);
      body.append(button("ncl-main", first ? "Confirm" : "Next", () => {
        const v = input.value.trim();
        if (chars(v) < 4) return void (error.textContent = "Use at least 4 characters.");
        if (!first) { first = v; return step(); }
        if (v !== first) return void (error.textContent = "They do not match. Try again.");
        onClose = null; done(v);
      }));
      input.focus();
    };
    onClose = () => done(null);
    step();
  });
}

/* Fingerprint or password. */
function verify(keep = false) {
  return new Promise((done) => {
    const body = screen("Unlock");
    onClose = () => done(false);
    const pass = () => { onClose = null; if (!keep) close(); done(true); }; // keep: next screen replaces this one, so Home never flashes
    hero(body, "lock", "Locked chats", "Use your fingerprint or Chat Lock password.");
    const { input, error } = field(body, "Password or PIN", "password");
    const finger = async () => {
      const r = await bio();
      if (r.ok) pass(); else error.textContent = r.error;
    };
    body.append(button("ncl-main", "Unlock", async () => {
      const s = load();
      if (Date.now() < (s.wait || 0)) return void (error.textContent = `Too many tries. Wait ${Math.ceil((s.wait - Date.now()) / 1000)} seconds.`);
      if (await matches(input.value.trim(), s.pass)) { save({ ...s, fails: 0, wait: 0 }); window.NetChatBio?.resetLockKey?.(true); return pass(); }
      const fails = (s.fails || 0) + 1;
      save({ ...s, fails, wait: fails >= 5 ? Date.now() + 30000 * 2 ** Math.min(fails - 5, 6) : 0 });
      error.textContent = "Wrong password.";
    }));
    if (canBio()) body.append(button("ncl-alt", "Use fingerprint", finger));
    let armed = false;
    body.append(button("ncl-link", "Forgot password?", async (e) => {
      if (canBio() && (await bio()).ok) return newPassword().then((ok) => { if (!keep || !ok) close(); done(ok); });
      if (!armed) { armed = true; e.target.textContent = "Tap again to reset"; return void (error.textContent = "Resetting unlocks these chats and CLEARS their messages for you."); }
      for (const id of load().ids) updateDoc(doc(window.netChatDB, "chats", id), { [`clearedFor.${uid()}`]: serverTimestamp() }).catch(console.warn);
      localStorage.removeItem("nc:lock:" + uid()); sync(); close();
    }));
    if (canBio()) finger();
    else if (/; wv\)/.test(navigator.userAgent)) error.textContent = "Update the NetChat app to use fingerprint.";
  });
}
async function newPassword() {
  const v = await create("Chat Lock password", "Password or PIN", "Your backup when fingerprint is unavailable. 4 or more characters.", "password");
  if (!v) return false;
  save({ ...load(), pass: await hash(v), fails: 0, wait: 0 });
  return true;
}
async function newCode() {
  const v = await create("Create secret code", "Secret code", "Use 4 or more letters, numbers, symbols or emojis. Type it in the search bar to find Locked chats.", "text");
  if (!v) return false;
  save({ ...load(), code: await hash(v), length: v.length, hidden: true });
  return true;
}

/* ---------- lock, list, settings ---------- */
function lock(id) {
  const body = screen("", { sheet: true });
  hero(body, "forum", "Keep this chat locked and hidden", "Use your fingerprint or password to open it. Locked chats are kept separate from your other chats.");
  body.append(button("ncl-main", "Continue", async () => {
    const first = !load().pass;
    if (first && !(await newPassword())) return close();
    close(); change(id, true); // the box goes away at once
    if (first && canBio()) await bio();
  }));
}
async function openList() { if (await verify(true)) list(); }
function list() {
  const body = screen("Locked chats", { menu: settings }), rows = el("div", "ncl-list");
  for (const id of load().ids) {
    const card = document.querySelector(`#chatList .chat-card[data-conversation-id="${CSS.escape(id)}"]`);
    if (!card) continue;
    const text = (q) => card.querySelector(q)?.textContent.trim() || "";
    const row = button("ncl-chat", "", () => {
      if (held) return void (held = false);
      root.classList.add("ncl-under"); unlocked = true; returnToList = true; card.click(); // list stays behind the chat
    });
    const img = el("img"), words = el("span"), name = text(".chat-info h3");
    img.src = card.querySelector("img")?.getAttribute("src") || "default-avatar.png"; img.alt = "";
    words.append(el("b", "", name), el("small", "", text(".chat-info p > :not(.msg-status)") || card.querySelector(".chat-info p")?.lastChild?.textContent.trim() || ""));
    row.append(img, words, el("time", "", text(".chat-right span:not(.badge)")));
    let timer, held = false;
    const ask = () => { held = true; unlockSheet(id, name); };
    row.onpointerdown = () => { held = false; timer = setTimeout(ask, 500); };
    row.onpointerup = row.onpointerleave = row.onpointercancel = () => clearTimeout(timer);
    row.oncontextmenu = (e) => { e.preventDefault(); clearTimeout(timer); ask(); };
    const open = button("ncl-icon", "", () => change(id, false, () => root && list()));
    open.append(icon("lock_open")); open.ariaLabel = "Unlock chat";
    const line = el("div", "ncl-row"); line.append(row, open); rows.append(line);
  }
  if (!rows.children.length) return void body.append(el("p", "", "No locked chats. Long-press a chat to lock it."));
  body.append(rows, el("p", "ncl-hint", "Press and hold a chat to unlock it."));
}
function unlockSheet(id, name) {
  const body = screen("", { sheet: true, back: list });
  body.append(el("h3", "", "Unlock " + name + "?"), el("p", "", "It will go back to your main chat list."));
  body.append(button("ncl-main", "Unlock chat", () => { list(); change(id, false, () => root && list()); }));
}
function option(body, title, text, state, fn) {
  const b = button("ncl-option", "", fn), words = el("div");
  words.append(el("strong", "", title), el("small", "", text));
  b.append(words, state); body.append(b);
}
function settings() {
  const s = load(), body = screen("Chat lock settings", { back: list });
  const reopen = () => settings();
  option(body, "Hide locked chats", "Remove Locked chats from your chat list. Enter your secret code in search to see it.", el("i", "ncl-switch" + (s.hidden ? " on" : "")), () => {
    if (s.hidden) { save({ ...load(), hidden: false }); return settings(); }
    const intro = screen("Hide locked chats", { back: settings });
    hero(intro, "password", "Hide your chats with a secret code", "Find locked chats by entering your code into the search bar in NetChat.");
    intro.append(button("ncl-main", "Create secret code", async () => { await newCode(); reopen(); }));
  });
  option(body, "Secret code", "Change the word, number or emojis that reveal Locked chats.", el("em", "", s.code ? "On" : "Off"), async () => { await newCode(); reopen(); });
  option(body, "Change password", "Update your backup password or PIN.", icon("chevron_right"), async () => { await newPassword(); reopen(); });
}

/* ---------- chat list, search, relock ---------- */
const chatList = document.getElementById("chatList");
const entry = button("ncl-entry", "", openList);
entry.append(icon("lock"), el("span", "", "Locked chats"));
chatList?.before(entry);
function sync() {
  const s = uid() ? load() : { ids: [] };
  chatList?.querySelectorAll(".chat-card[data-conversation-id]").forEach((c) => c.classList.toggle("nc-locked", s.ids.includes(c.dataset.conversationId)));
  entry.hidden = !s.ids.length || (s.hidden && !revealed);
  if (uid()) window.NetChatBio?.setLocked?.(JSON.stringify(s.ids));
}
if (chatList) new MutationObserver(sync).observe(chatList, { childList: true });
sync();

const search = document.getElementById("firstSearchBar");
let timer;
search?.setAttribute("autocomplete", "off");
search?.addEventListener("input", () => {
  clearTimeout(timer);
  const value = search.value.trim();
  if (value) revealed = false, sync();
  const s = uid() && load();
  if (!s?.hidden || value.length !== s.length) return;
  timer = setTimeout(async () => {
    if (!(await matches(value, s.code)) || search.value.trim() !== value) return;
    search.value = ""; search.dispatchEvent(new Event("input")); search.blur();
    revealed = true; sync();
  }, 250);
});

document.addEventListener("visibilitychange", () => {
  if (document.hidden) { hiddenAt = Date.now(); return; }
  if (Date.now() - hiddenAt < 30000) return; // lets photo and file pickers return
  unlocked = revealed = false; close(); sync();
  const chat = document.getElementById("chatScreen");
  if (chat && isLocked(chat.dataset.conversationId)) chat.style.display = "none";
});

/* Lock / Unlock inside the open chat's three-dot menu. */
const item = document.getElementById("chatLockMenuItem");
const openId = () => document.getElementById("chatScreen")?.dataset.conversationId;
const label = () => { if (item) item.lastElementChild.textContent = uid() && isLocked(openId()) ? "Unlock chat" : "Lock chat"; };
document.getElementById("chatMenuBtn")?.addEventListener("click", label, true);
item?.addEventListener("click", () => {
  const id = openId(); if (!id) return;
  document.body.click(); // closes the menu
  if (isLocked(id)) change(id, false); else lock(id);
});

window.NCLock = {
  isLocked, lock,
  async allow(id) {
    if (!isLocked(id) || unlocked) { unlocked = false; return true; }
    return verify();
  },
};
