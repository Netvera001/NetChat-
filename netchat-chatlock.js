/* NetChat Chat Lock: device-only privacy lock. No link to admin permissions. */
import { doc, updateDoc, serverTimestamp } from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";

const uid = () => window.netChatAuthUser?.uid;
const load = () => ({ ids: [], hidden: false, ...JSON.parse(localStorage.getItem("nc:lock:" + uid()) || "{}") });
const save = (s) => { localStorage.setItem("nc:lock:" + uid(), JSON.stringify(s)); sync(); };
const isLocked = (id) => !!uid() && load().ids.includes(id);
const chars = (v) => [...new Intl.Segmenter().segment(v)].length;
let unlocked = false, revealed = false, returnToList = false;
// Back from a chat opened in Locked chats returns to Locked chats.
/* Small Undo bar. */
let bar, barTimer;
function undoBar(message, undo, label = "Undo") {
  bar?.remove(); clearTimeout(barTimer);
  bar = el("div", "nxup-toast show ncl-toast");
  bar.append(el("span", "", message), button("", label, () => { bar.remove(); undo(); }));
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

/* ---------- fingerprint: the app uses BiometricBridge.kt, a phone browser uses WebAuthn ---------- */
const native = () => !!window.NetChatBio?.unlock;
const canBio = () => native() || (!!window.PublicKeyCredential && !/; wv\)/.test(navigator.userAgent));
const random = () => crypto.getRandomValues(new Uint8Array(32));
let asking = false, picking = false;
async function bio() {
  asking = true;
  try {
    if (native()) {
      window.NetChatBio.resetLockKey?.(true); // replaces a key made invalid by newly added fingerprints
      return await new Promise((done) => { window.ncLockBio = done; window.NetChatBio.unlock(); });
    }
    const key = "nc:lockcred:" + uid(), saved = localStorage.getItem(key);
    if (saved) await navigator.credentials.get({ publicKey: { challenge: random(), userVerification: "required", allowCredentials: [{ type: "public-key", id: Uint8Array.from(atob(saved), (c) => c.charCodeAt(0)) }] } });
    else {
      const made = await navigator.credentials.create({ publicKey: { challenge: random(), rp: { name: "NetChat" }, user: { id: random(), name: "Chat Lock", displayName: "Chat Lock" },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }], authenticatorSelection: { authenticatorAttachment: "platform", userVerification: "required" } } });
      localStorage.setItem(key, b64(made.rawId));
    }
    return { ok: true };
  } catch { return { ok: false, error: "Fingerprint was not confirmed. Try again." }; }
  finally { asking = false; }
}
const NEEDS_APP = "Update the NetChat app to use fingerprint.";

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

/* Fingerprint only. The old password box remains only where an earlier lock exists and fingerprint cannot run. */
function verify(keep = false) {
  return new Promise((done) => {
    const body = screen("Unlock");
    onClose = () => done(false);
    const pass = () => { onClose = null; if (!keep) close(); done(true); };
    hero(body, "fingerprint", "Locked chats", "Touch the fingerprint sensor to open.");
    if (canBio()) {
      const error = el("p", "ncl-error");
      const finger = async () => { const r = await bio(); if (r.ok) pass(); else error.textContent = r.error; };
      body.append(error, button("ncl-main", "Use fingerprint", finger));
      finger();
    } else if (load().pass) {
      const { input, error } = field(body, "Password or PIN", "password");
      error.textContent = NEEDS_APP;
      body.append(button("ncl-main", "Unlock", async () => {
        if (await matches(input.value.trim(), load().pass)) return pass();
        error.textContent = "Wrong password.";
      }));
    } else body.append(el("p", "ncl-error", NEEDS_APP));
  });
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
  hero(body, "forum", "Keep this chat locked and hidden", "Only your fingerprint opens it. Locked chats are kept separate from your other chats.");
  body.append(button("ncl-main", "Continue", async () => {
    close(); // the box goes away, then the fingerprint prompt shows at once
    if (canBio()) {
      const r = await bio();
      if (!r.ok) return undoBar(r.error, () => lock(id), "Retry");
    } else if (!load().pass) return undoBar(NEEDS_APP, () => {}, "OK");
    else if (!(await verify())) return;
    change(id, true);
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

// Choosing a photo or file also leaves the page; that must not relock.
const filePick = HTMLInputElement.prototype.click;
HTMLInputElement.prototype.click = function () { if (this.type === "file") picking = true; return filePick.call(this); };
document.addEventListener("click", (e) => { if (e.target.matches?.('input[type="file"]')) picking = true; }, true);
document.addEventListener("visibilitychange", async () => {
  if (document.hidden || asking) return;
  if (picking) { picking = false; return; }
  const chat = document.getElementById("chatScreen");
  const openChat = !!chat?.getClientRects().length && isLocked(chat.dataset.conversationId);
  const hadList = !!root;
  unlocked = revealed = returnToList = false; sync();
  if (!openChat && !hadList) return;
  close();
  if (!(await verify())) { if (openChat) document.getElementById("closeChatBtn")?.click(); }
  else if (!openChat) list();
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
