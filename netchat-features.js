/* NetChat — five advanced features (Spark plan, no Cloud Functions):
   1 Advanced Message Search   2 Scheduled messages   3 Individual message expiration
   4 Chat folders              5 Message translation (free MyMemory API)
   Everything attaches to the existing app through window.netChat* hooks and DOM events. */
import * as F from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const toast = (m) => { try { (window.netChatToast || console.log)(m); } catch { /* ignore */ } };
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage unavailable */ } }
};
const db = () => window.netChatDB;
const me = () => window.netChatAuthUser?.uid || null;
const ms = (t) => (t?.toMillis ? t.toMillis() : t instanceof Date ? t.getTime() : t ? new Date(t).getTime() : 0);
const sleep = (n) => new Promise((r) => setTimeout(r, n));
async function whenReady() {
  for (let i = 0; i < 200; i++) { if (db() && me()) return true; await sleep(150); }
  return false;
}
const fmtDT = (t) => { const n = ms(t); return n ? new Date(n).toLocaleString([], { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : ""; };
const fmtLeft = (n) => {
  if (n <= 0) return "now";
  const s = Math.ceil(n / 1000);
  if (s < 60) return s + "s";
  if (s < 3600) return Math.ceil(s / 60) + "m";
  if (s < 86400) return Math.floor(s / 3600) + "h " + Math.floor((s % 3600) / 60) + "m";
  return Math.floor(s / 86400) + "d " + Math.floor((s % 86400) / 3600) + "h";
};
const icon = (n) => `<span class="material-symbols-outlined">${n}</span>`;

/* ---------------- shared sheet ---------------- */
function sheet(title, bodyHTML, opts = {}) {
  const root = document.createElement("div");
  root.className = "nf-overlay";
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-modal", "true");
  root.setAttribute("aria-label", title);
  root.innerHTML = `<div class="nf-sheet"><div class="nf-head"><h2>${esc(title)}</h2><button type="button" class="nf-x" aria-label="Close">${icon("close")}</button></div><div class="nf-body">${bodyHTML}</div></div>`;
  const close = () => { root.remove(); document.removeEventListener("keydown", onKey); opts.onClose?.(); };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  document.addEventListener("keydown", onKey);
  root.addEventListener("mousedown", (e) => { if (e.target === root) close(); });
  $(".nf-x", root).addEventListener("click", close);
  document.body.appendChild(root);
  return { root, body: $(".nf-body", root), close };
}

/* =====================================================================
   4. CHAT FOLDERS  (stored in user/{uid}/chatLists, shared with "Add to list")
   ===================================================================== */
const Folders = (() => {
  let lists = [];            // {id,name,ids:Set}
  let unsub = null, started = false, activeKey = "all";
  const nav = () => $(".fitter-side");
  const keyOf = (l) => "f:" + l.id;
  const workList = () => lists.find((l) => l.name.trim().toLowerCase() === "work");
  const has = (key, conv) => {
    if (key === "f:__work") return false;
    const l = lists.find((x) => keyOf(x) === key);
    return !!l && l.ids.has(conv);
  };
  window.netChatFolderHas = has;

  function cardUnread(card) { const n = parseInt($(".badge", card)?.textContent || "0", 10); return Number.isFinite(n) ? n : 0; }
  function updateCounts() {
    const cards = $$("#chatList .chat-card[data-conversation-id]");
    const sum = (fn) => cards.filter(fn).reduce((a, c) => a + cardUnread(c), 0);
    const set = (btn, n) => { if (!btn) return; if (n > 0) { btn.dataset.nfCount = n > 99 ? "99+" : String(n); btn.classList.toggle("nf-unread-hot", btn.dataset.nfKey === "unread" || btn.textContent.trim() === "Unread"); } else { delete btn.dataset.nfCount; btn.classList.remove("nf-unread-hot"); } };
    $$(".fitter-side .top-item").forEach((b) => {
      const label = (b.dataset.nfKey || b.textContent.trim().toLowerCase());
      if (b.classList.contains("nf-manage")) return;
      if (label === "all") set(b, sum(() => true));
      else if (label === "unread") set(b, sum((c) => cardUnread(c) > 0));
      else if (label === "favourites") set(b, sum((c) => c.dataset.isFavorite === "true"));
      else if (label === "groups") set(b, sum((c) => c.dataset.isGroup === "true"));
      else if (label === "personal") set(b, sum((c) => c.dataset.isGroup !== "true"));
      else if (label.startsWith("f:")) set(b, sum((c) => has(label, c.dataset.conversationId)));
    });
    // "Unread" shows the number of conversations with unread messages; the others show unread messages inside them.
    const u = $$(".fitter-side .top-item").find((b) => b.textContent.trim() === "Unread");
    if (u) { const n = cards.filter((c) => cardUnread(c) > 0).length; if (n) u.dataset.nfCount = String(n); }
  }

  function buildTabs() {
    const n = nav(); if (!n) return;
    const byLabel = {}; $$(".top-item", n).forEach((b) => { if (!b.dataset.nfKey && !b.classList.contains("nf-manage")) byLabel[b.textContent.trim().toLowerCase()] = b; });
    $$(".top-item[data-nf-key], .top-item.nf-manage", n).forEach((b) => b.remove());
    const mk = (label, key) => { const b = document.createElement("button"); b.type = "button"; b.className = "top-item"; b.textContent = label; b.dataset.nfKey = key; return b; };
    const order = [];
    order.push(byLabel.all, mk("Personal", "personal"), byLabel.groups);
    const w = workList();
    order.push(mk("Work", w ? keyOf(w) : "f:__work"), byLabel.unread, byLabel.favourites);
    lists.filter((l) => l !== w).sort((a, b) => a.name.localeCompare(b.name)).forEach((l) => order.push(mk(l.name, keyOf(l))));
    order.filter(Boolean).forEach((b) => n.appendChild(b));
    const manage = document.createElement("button");
    manage.type = "button"; manage.className = "top-item nf-manage"; manage.title = "Manage folders"; manage.setAttribute("aria-label", "Manage folders");
    manage.innerHTML = icon("create_new_folder");
    manage.addEventListener("click", (e) => { e.stopPropagation(); openManager(); });
    n.appendChild(manage);
    // the placeholder Work tab becomes the real folder once its list exists
    if (activeKey === "f:__work" && w) { activeKey = keyOf(w); window.netChatSetChatFilter?.(activeKey); }
    // keep the active state consistent after a rebuild
    const act = $$(".top-item", n).find((b) => (b.dataset.nfKey || b.textContent.trim().toLowerCase()) === activeKey) || byLabel.all;
    $$(".top-item", n).forEach((b) => b.classList.toggle("active", b === act));
    if (activeKey.startsWith("f:") && !$$(".top-item", n).some((b) => b.dataset.nfKey === activeKey)) { activeKey = "all"; window.netChatSetChatFilter?.("all"); byLabel.all?.classList.add("active"); }
    updateCounts(); updateBar();
  }

  function updateBar() {
    let bar = $("#nfFolderBar");
    const isFolder = activeKey.startsWith("f:") || activeKey === "f:__work";
    if (!isFolder) { bar?.remove(); return; }
    if (!bar) { bar = document.createElement("div"); bar.id = "nfFolderBar"; bar.className = "nf-fold-row"; bar.style.cssText = "margin:0 0 12px"; $("#chatList")?.before(bar); }
    const l = lists.find((x) => keyOf(x) === activeKey);
    const name = l ? l.name : "Work";
    const count = l ? l.ids.size : 0;
    bar.innerHTML = `<div class="nf-fn"><b>${esc(name)}</b><small>${count} chat${count === 1 ? "" : "s"} in this folder</small></div><button type="button" class="nf-btn small primary" data-act="add">${icon("add")} Add chats</button>`;
    $("[data-act=add]", bar).onclick = () => openPicker(l ? l.id : null, name);
  }

  async function ensureList(name) {
    const existing = lists.find((l) => l.name.trim().toLowerCase() === name.trim().toLowerCase());
    if (existing) return existing.id;
    const ref = await F.addDoc(F.collection(db(), "user", me(), "chatLists"), { name: name.trim(), conversationIds: [], createdAt: F.serverTimestamp(), updatedAt: F.serverTimestamp() });
    return ref.id;
  }
  async function toggleChat(listId, conv, on) {
    await F.updateDoc(F.doc(db(), "user", me(), "chatLists", listId), { conversationIds: on ? F.arrayUnion(conv) : F.arrayRemove(conv), ...(on ? {} : { chats: F.arrayRemove(conv) }), updatedAt: F.serverTimestamp() });
  }

  function openPicker(listId, name) {
    const cards = $$("#chatList .chat-card[data-conversation-id]").map((c) => ({ id: c.dataset.conversationId, name: $("h3", c)?.textContent || "Chat", img: $("img", c)?.src || "default-avatar.png" }));
    const l = lists.find((x) => x.id === listId);
    const sel = new Set(l ? l.ids : []);
    const s = sheet(`Add chats to “${name}”`, cards.length ? `<div class="nf-note">Tap a chat to add or remove it. Folders only organise your list — messages are never changed.</div><div id="nfPickList" style="display:flex;flex-direction:column;gap:8px"></div><div class="nf-actions"><button class="nf-btn primary" id="nfPickDone">Save</button></div>` : `<div class="nf-empty">${icon("forum")}You have no conversations to add yet.</div>`);
    if (!cards.length) return;
    const draw = () => { $("#nfPickList", s.root).innerHTML = cards.map((c) => `<button type="button" class="nf-pick ${sel.has(c.id) ? "on" : ""}" data-id="${esc(c.id)}"><img src="${esc(c.img)}" alt=""><span class="n">${esc(c.name)}</span><span class="box">✓</span></button>`).join(""); };
    draw();
    s.root.addEventListener("click", (e) => { const b = e.target.closest(".nf-pick"); if (!b) return; const id = b.dataset.id; sel.has(id) ? sel.delete(id) : sel.add(id); draw(); });
    $("#nfPickDone", s.root).onclick = async (e) => {
      const btn = e.currentTarget; btn.disabled = true;
      try {
        const id = listId || await ensureList(name);
        const before = new Set(l ? l.ids : []);
        const add = [...sel].filter((x) => !before.has(x)), rem = [...before].filter((x) => !sel.has(x));
        if (add.length) await F.updateDoc(F.doc(db(), "user", me(), "chatLists", id), { conversationIds: F.arrayUnion(...add), updatedAt: F.serverTimestamp() });
        if (rem.length) await F.updateDoc(F.doc(db(), "user", me(), "chatLists", id), { conversationIds: F.arrayRemove(...rem), chats: F.arrayRemove(...rem), updatedAt: F.serverTimestamp() });
        toast("Folder updated"); s.close();
      } catch (err) { console.warn(err); toast(err.code === "permission-denied" ? "Could not save the folder (permission denied)." : "Could not save the folder. Check your connection."); btn.disabled = false; }
    };
  }

  function openManager() {
    const s = sheet("Chat folders", `<div class="nf-note">Folders sync to your NetChat account, so they follow you across devices. All, Personal, Groups and Unread are automatic. <b>Work</b> and your own folders hold the chats you choose.</div><div id="nfFoldList" style="display:flex;flex-direction:column;gap:9px"></div><label style="display:flex;gap:8px;margin:8px 0"><input type="checkbox" id="nfAuto" ${auto()?.on ? "checked" : ""}> Translate all incoming messages automatically (private and groups)</label><label class="nf-field">New folder<input id="nfNewName" maxlength="30" placeholder="e.g. Family, Church, Clients" autocomplete="off"></label><div class="nf-actions"><button class="nf-btn primary" id="nfCreate">${icon("create_new_folder")} Create folder</button></div>`);
    const draw = () => {
      const rows = [...(workList() ? [] : [{ id: null, name: "Work", ids: new Set() }]), ...lists].sort((a, b) => (a.name.toLowerCase() === "work" ? -1 : b.name.toLowerCase() === "work" ? 1 : a.name.localeCompare(b.name)));
      $("#nfFoldList", s.root).innerHTML = rows.map((l) => `<div class="nf-fold-row" data-id="${esc(l.id || "")}" data-name="${esc(l.name)}"><div class="nf-fn"><b>${esc(l.name)}</b><small>${l.ids.size} chat${l.ids.size === 1 ? "" : "s"}</small></div><button type="button" class="nf-btn small" data-act="add">${icon("playlist_add")} Chats</button>${l.id ? `<button type="button" class="nf-btn small danger" data-act="del" aria-label="Delete folder">${icon("delete")}</button>` : ""}</div>`).join("");
    };
    draw();
    const unsubDraw = () => draw();
    window.addEventListener("nf:folders", unsubDraw);
    const oldClose = s.close; s.close = () => { window.removeEventListener("nf:folders", unsubDraw); oldClose(); };
    $(".nf-x", s.root).onclick = s.close;
    s.root.addEventListener("click", async (e) => {
      const row = e.target.closest(".nf-fold-row"), b = e.target.closest("[data-act]"); if (!row || !b) return;
      const id = row.dataset.id || null, name = row.dataset.name;
      if (b.dataset.act === "add") { s.close(); openPicker(id, name); }
      if (b.dataset.act === "del") {
        if (!confirm(`Delete the folder “${name}”? Your chats and messages are not affected.`)) return;
        try { await F.deleteDoc(F.doc(db(), "user", me(), "chatLists", id)); if (activeKey === "f:" + id) { activeKey = "all"; window.netChatSetChatFilter?.("all"); } toast("Folder deleted"); } catch (err) { console.warn(err); toast("Could not delete the folder"); }
      }
    });
    $("#nfCreate", s.root).onclick = async () => {
      const inp = $("#nfNewName", s.root), name = inp.value.trim();
      if (!name) return toast("Enter a folder name");
      if (["all", "personal", "groups", "unread", "favourites"].includes(name.toLowerCase())) return toast("That name is already used by an automatic folder");
      if (lists.some((l) => l.name.toLowerCase() === name.toLowerCase())) return toast("You already have a folder with that name");
      try { await ensureList(name); inp.value = ""; toast(`Folder “${name}” created`); } catch (err) { console.warn(err); toast(err.code === "permission-denied" ? "Could not create the folder (permission denied)." : "Could not create the folder"); }
    };
  }

  async function start() {
    if (started) return; started = true;
    if (!(await whenReady())) { started = false; return; }
    buildTabs();
    const n = nav();
    n?.addEventListener("click", (e) => {
      const b = e.target.closest(".top-item"); if (!b || b.classList.contains("nf-manage")) return;
      $$(".top-item", n).forEach((x) => x.classList.toggle("active", x === b));
      activeKey = b.dataset.nfKey || b.textContent.trim().toLowerCase();
      if (b.dataset.nfKey) window.netChatSetChatFilter?.(b.dataset.nfKey);
      updateBar();
    });
    let t; const mo = new MutationObserver(() => { clearTimeout(t); t = setTimeout(updateCounts, 120); });
    const cl = $("#chatList"); if (cl) mo.observe(cl, { childList: true, subtree: true, characterData: true });
    unsub = F.onSnapshot(F.collection(db(), "user", me(), "chatLists"), (snap) => {
      lists = snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((x) => typeof x.name === "string" && x.name.trim()).map((x) => ({ id: x.id, name: x.name, ids: new Set([...(x.conversationIds || []), ...(x.chats || [])]) }));
      buildTabs(); window.netChatApplyChatFilters?.(); window.dispatchEvent(new Event("nf:folders"));
    }, (err) => { console.warn("Folders listener:", err.code || err); });
  }
  return { start, openManager, updateCounts };
})();

/* =====================================================================
   3. INDIVIDUAL MESSAGE EXPIRATION
   ===================================================================== */
const Expiry = (() => {
  let pending = null;                    // {kind:'timed'|'viewed', seconds, label}
  const OPTS = [["After being viewed", "viewed"], ["1 minute", 60], ["5 minutes", 300], ["30 minutes", 1800], ["1 hour", 3600], ["6 hours", 21600], ["12 hours", 43200], ["24 hours", 86400], ["2 days", 172800], ["7 days", 604800], ["Custom…", "custom"]];
  const VIEW_OPTS = [["10 seconds", 10], ["30 seconds", 30], ["1 minute", 60], ["5 minutes", 300], ["1 hour", 3600], ["24 hours", 86400]];
  const lab = (s) => s % 86400 === 0 ? `${s / 86400} day${s / 86400 > 1 ? "s" : ""}` : s % 3600 === 0 ? `${s / 3600} hour${s / 3600 > 1 ? "s" : ""}` : s % 60 === 0 ? `${s / 60} min` : `${s} sec`;

  window.netChatTakeExpiry = () => { const p = pending; pending = null; paintChip(); return p; };

  function paintChip() {
    let chip = $("#nfExpiryChip");
    if (!pending) { chip?.classList.remove("show"); return; }
    if (!chip) {
      chip = document.createElement("div"); chip.id = "nfExpiryChip"; chip.className = "nf-pending";
      const pill = $(".input-glass-pill") || $("#messageInput")?.parentElement;
      pill?.parentElement?.insertBefore(chip, pill);
    }
    chip.innerHTML = `${icon("timer")}<span>${pending.kind === "viewed" ? `Disappears ${esc(lab(pending.seconds))} after viewed` : `Expires in ${esc(lab(pending.seconds))}`}</span><button type="button" aria-label="Remove expiry">×</button>`;
    $("button", chip).onclick = () => { pending = null; paintChip(); };
    chip.classList.add("show");
  }

  function openPicker() {
    const s = sheet("Message expiration", `<div class="nf-note">Applies only to the <b>next message you send</b>. Your chat’s Disappearing Messages setting is unchanged — if both apply, whichever ends first wins.</div>
      <div class="nf-chips" id="nfExpChips">${OPTS.map(([l, v]) => `<button type="button" class="nf-chip" data-v="${v}">${esc(l)}</button>`).join("")}</div>
      <div id="nfExpView" hidden><div class="nf-warn"><b>After being viewed:</b> the countdown starts when the recipient first opens the chat and sees the message — not when you send it. Until then it stays. Choose how long it remains after that:</div><div class="nf-chips" style="margin-top:10px">${VIEW_OPTS.map(([l, v]) => `<button type="button" class="nf-chip" data-vv="${v}">${esc(l)}</button>`).join("")}</div></div>
      <div id="nfExpCustom" hidden><div class="nf-field"><span>Custom time</span><div style="display:flex;gap:8px"><input id="nfCN" type="number" min="1" value="2" inputmode="numeric" style="flex:1"><select id="nfCU" style="flex:1"><option value="60">minutes</option><option value="3600">hours</option><option value="86400">days</option></select></div></div><div class="nf-actions"><button class="nf-btn primary" id="nfCOk">Set expiration</button></div></div>
      <div class="nf-note">Expired messages disappear for both of you and are deleted from the server when either device is online. Nothing here prevents screenshots or another device from capturing a message while it is visible.</div>
      ${pending ? `<div class="nf-actions"><button class="nf-btn danger" id="nfExpOff">${icon("timer_off")} Remove expiration</button></div>` : ""}`);
    const done = (p) => { pending = p; paintChip(); s.close(); toast(`Next message: ${p.kind === "viewed" ? "disappears " + lab(p.seconds) + " after viewed" : "expires in " + lab(p.seconds)}`); };
    s.root.addEventListener("click", (e) => {
      const c = e.target.closest("[data-v]"), v = e.target.closest("[data-vv]");
      if (c) { $$("#nfExpChips .nf-chip", s.root).forEach((x) => x.classList.toggle("on", x === c)); const val = c.dataset.v; $("#nfExpView", s.root).hidden = val !== "viewed"; $("#nfExpCustom", s.root).hidden = val !== "custom"; if (val !== "viewed" && val !== "custom") done({ kind: "timed", seconds: +val }); }
      if (v) done({ kind: "viewed", seconds: +v.dataset.vv });
    });
    $("#nfCOk", s.root).onclick = () => { const n = Math.floor(+$("#nfCN", s.root).value), u = +$("#nfCU", s.root).value, sec = n * u; if (!(n >= 1)) return toast("Enter a valid number"); if (sec < 60 || sec > 30 * 86400) return toast("Choose between 1 minute and 30 days"); done({ kind: "timed", seconds: sec }); };
    $("#nfExpOff", s.root)?.addEventListener("click", () => { pending = null; paintChip(); s.close(); });
  }

  /* ----- badges, "viewed" activation, hiding, cleanup (run after every render of the open chat) ----- */
  const started = new Set();   // message ids whose view-timer we already started
  const timers = new Map();
  let tick = null;
  function onRendered(ev) {
    const conv = ev.detail?.conversationId, docs = window.currentChatSnapshotDocs || ev.detail?.snapshot?.docs || [];
    const uid = me(); if (!uid || !conv) return;
    const now = Date.now();
    docs.forEach((d) => {
      const m = d.data(), kind = m.expiryKind;
      // Chat-wide expiry (messages without expiryKind) is cleaned up by netchat-messaging.js (single, idempotent sweeper).
      if (kind !== "timed" && kind !== "viewed") return;
      const id = d.id, exp = ms(m.expiresAt), mine = m.senderId === uid;
      if (kind === "viewed" && !mine && !exp && !started.has(id) && m.viewTimer) {
        started.add(id);
        const at = new Date(Date.now() + Number(m.viewTimer) * 1000);
        F.updateDoc(d.ref, { expiresAt: at }).then(() => {
          const r = $(`#chatMessagesBody [data-message-id="${CSS.escape(id)}"]`);
          if (r) { r.dataset.nfExpiry = String(at.getTime()); clearTimeout(timers.get(id)); timers.set(id, setTimeout(() => vanish(r, d.ref), Number(m.viewTimer) * 1000 + 50)); }
        }).catch((e) => { started.delete(id); console.warn("View timer not started:", e.code || e); });
      }
      if (exp && exp <= now) { F.deleteDoc(d.ref).catch(() => {}); return; }   // cleanup (rule allows participants once expired)
      const row = $(`#chatMessagesBody [data-message-id="${CSS.escape(id)}"]`); if (!row) return;
      row.dataset.nfExpiry = exp ? String(exp) : "";
      row.dataset.nfKind = kind;
      row.dataset.nfView = m.viewTimer || "";
      let b = $(".nf-exp", row);
      if (!b) { b = document.createElement("span"); b.className = "nf-exp"; ($(".msg-meta", row) || $(".msg-bubble", row) || row).appendChild(b); }
      b.dataset.id = id;
      if (exp) { clearTimeout(timers.get(id)); timers.set(id, setTimeout(() => vanish(row, d.ref), Math.max(0, exp - Date.now()) + 50)); }
    });
    paintBadges();
    if (!tick) tick = setInterval(paintBadges, 1000);
  }
  function vanish(row, ref) {
    if (!row.isConnected) return;
    row.classList.add("nf-vanish");
    setTimeout(() => row.remove(), 450);
    F.deleteDoc(ref).catch(() => {});
  }
  function paintBadges() {
    const rows = $$("#chatMessagesBody [data-nf-kind]");
    if (!rows.length && tick) { clearInterval(tick); tick = null; return; }
    rows.forEach((row) => {
      const b = $(".nf-exp", row); if (!b) return;
      const exp = +row.dataset.nfExpiry || 0, left = exp - Date.now();
      let t;
      if (exp) t = fmtLeft(left); else t = row.classList.contains("outgoing") ? `after viewed · ${lab(+row.dataset.nfView || 0)}` : "starts when opened";
      b.classList.toggle("soon", !!exp && left < 60000);
      b.innerHTML = `${icon("timer")}${esc(t)}`;
      b.title = exp ? "This message will disappear for everyone" : "Disappears after the recipient views it";
    });
  }
  window.addEventListener("netchat:messages-rendered", onRendered);
  window.addEventListener("netchat:chat-closed", () => { timers.forEach(clearTimeout); timers.clear(); });
  return { openPicker };
})();

/* =====================================================================
   2. SCHEDULED MESSAGES  (user/{uid}/scheduledMessages, delivered through the normal message path)
   ===================================================================== */
const Sched = (() => {
  let items = [], unsub = null, nextTimer = null, poll = null;
  const inflight = new Set(), backoff = new Map();
  const tzName = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "your device time zone"; } catch { return "your device time zone"; } };
  const toLocalInput = (d) => { const p = (n) => String(n).padStart(2, "0"); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`; };
  const col = () => F.collection(db(), "user", me(), "scheduledMessages");

  function updateBadge() {
    const n = items.filter((i) => i.status === "scheduled").length;
    $$(".nf-sched-btn .nf-dot").forEach((d) => { d.textContent = n; d.hidden = !n; });
  }

  async function deliver(it) {
    if (inflight.has(it.id)) return;
    if ((backoff.get(it.id) || 0) > Date.now()) return;
    inflight.add(it.id);
    try {
      const uid = me(), chatRef = F.doc(db(), "chats", it.chatId), msgRef = F.doc(db(), "chats", it.chatId, "messages", "sch_" + it.id), schedRef = F.doc(col(), it.id);
      const [chatSnap, already] = await Promise.all([F.getDoc(chatRef), F.getDoc(msgRef)]);
      if (already.exists()) { await F.updateDoc(schedRef, { status: "sent", sentAt: F.serverTimestamp(), updatedAt: F.serverTimestamp() }); return; }   // never send twice
      if (!chatSnap.exists()) throw Object.assign(new Error("Conversation no longer exists"), { code: "gone" });
      const chat = chatSnap.data(), convSeconds = Number(chat.disappearingSeconds) || 0;
      const batch = F.writeBatch(db());
      batch.set(msgRef, { clientId: "sch_" + it.id, senderId: uid, text: it.text, media: [], timestamp: F.serverTimestamp(), status: "sent", replyTo: null, ...(convSeconds > 0 ? { expiresAt: new Date(Date.now() + convSeconds * 1000) } : {}) });
      batch.update(schedRef, { status: "sent", sentAt: F.serverTimestamp(), updatedAt: F.serverTimestamp() });
      await batch.commit();
      const upd = { lastMessage: it.text.slice(0, 200), lastMessageSenderId: uid, lastMessageAt: F.serverTimestamp(), lastMessageStatus: "sent", lastMessageId: msgRef.id };
      (chat.participants || []).filter((p) => p !== uid).forEach((p) => { upd[`unreadCount.${p}`] = F.increment(1); });
      try { await F.updateDoc(chatRef, upd); } catch (e) { console.warn("Scheduled message sent; preview update failed:", e.code || e); }
      window.netChatPlaySound?.("sent");
      toast(`Scheduled message sent to ${it.targetName || "your chat"}`);
    } catch (e) {
      console.warn("Scheduled delivery failed:", e.code || e);
      backoff.set(it.id, Date.now() + 60000);
      if (e.code === "gone") toast("A scheduled message could not be delivered: the conversation no longer exists.");
    } finally { inflight.delete(it.id); }
  }
  function schedule() {
    clearTimeout(nextTimer);
    const due = items.filter((i) => i.status === "scheduled");
    const now = Date.now();
    due.filter((i) => ms(i.sendAt) <= now).forEach(deliver);
    const future = due.map((i) => ms(i.sendAt)).filter((t) => t > now).sort((a, b) => a - b)[0];
    if (future) nextTimer = setTimeout(schedule, Math.min(future - now + 100, 2147000000));
  }

  async function start() {
    if (unsub) return;
    if (!(await whenReady())) return;
    unsub = F.onSnapshot(F.query(col(), F.where("status", "==", "scheduled")), (snap) => {
      const keep = items.filter((i) => i.status !== "scheduled");
      items = [...keep, ...snap.docs.map((d) => ({ id: d.id, ...d.data() }))];
      updateBadge(); schedule(); window.dispatchEvent(new Event("nf:sched"));
    }, (e) => console.warn("Scheduled listener:", e.code || e));
    poll = setInterval(schedule, 15000);     // safety net while the app is open
    window.addEventListener("online", schedule);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) schedule(); });
  }

  function dialog(existing) {
    const input = $("#messageInput");
    const conv = window.netChatGetActiveConversation?.();
    const text0 = existing ? existing.text : (input?.value || "").trim();
    if (!existing) {
      if (!conv?.conversationId) return toast("Open a conversation first");
      if (!text0) return toast("Write a message first, then hold the send button to schedule it");
      if (!$("#chatMediaPreview")?.hidden) return toast("Only text messages can be scheduled. Remove the attachment first.");
    }
    const base = existing ? new Date(ms(existing.sendAt)) : new Date(Date.now() + 3600e3);
    base.setSeconds(0, 0);
    const quick = [["In 1 hour", () => new Date(Date.now() + 3600e3)], ["This evening", () => { const d = new Date(); d.setHours(19, 0, 0, 0); if (d <= new Date()) d.setDate(d.getDate() + 1); return d; }], ["Tomorrow 9 AM", () => { const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0); return d; }], ["Next Monday", () => { const d = new Date(); d.setDate(d.getDate() + ((8 - d.getDay()) % 7 || 7)); d.setHours(9, 0, 0, 0); return d; }]];
    const s = sheet(existing ? "Edit scheduled message" : "Schedule message", `
      <label class="nf-field">Message<textarea id="nfSText" maxlength="4000" ${existing ? "" : ""}>${esc(text0)}</textarea></label>
      <label class="nf-field">Deliver on<input type="datetime-local" id="nfSWhen" value="${toLocalInput(base)}" min="${toLocalInput(new Date(Date.now() + 60000))}"></label>
      <div class="nf-chips">${quick.map(([l], i) => `<button type="button" class="nf-chip" data-q="${i}">${l}</button>`).join("")}</div>
      <div class="nf-note">Time zone: <b>${esc(tzName())}</b> (your device). <br>The recipient sees nothing until delivery.</div>
      <div class="nf-warn"><b>Please note:</b> NetChat has no server on the free plan, so a scheduled message is sent by <b>this app while it is open</b> (a tab or the installed app). If NetChat is closed at the scheduled time, it is sent the next time you open NetChat while signed in. It is <b>not</b> guaranteed to arrive on time.</div>
      <div class="nf-actions"><button class="nf-btn" data-x>Cancel</button><button class="nf-btn primary" id="nfSOk">${icon("schedule_send")} ${existing ? "Save changes" : "Schedule"}</button></div>`);
    s.root.addEventListener("click", (e) => { const q = e.target.closest("[data-q]"); if (q) $("#nfSWhen", s.root).value = toLocalInput(quick[+q.dataset.q][1]()); if (e.target.closest("[data-x]")) s.close(); });
    $("#nfSOk", s.root).onclick = async (e) => {
      const btn = e.currentTarget, text = $("#nfSText", s.root).value.trim(), when = new Date($("#nfSWhen", s.root).value);
      if (!text) return toast("The message can’t be empty");
      if (isNaN(when)) return toast("Choose a date and time");
      if (when.getTime() < Date.now() + 55000) return toast("Pick a time at least one minute from now");
      if (when.getTime() > Date.now() + 365 * 86400e3) return toast("Pick a date within the next year");
      btn.disabled = true;
      try {
        if (existing) await F.updateDoc(F.doc(col(), existing.id), { text, sendAt: F.Timestamp.fromDate(when), updatedAt: F.serverTimestamp() });
        else {
          const chatSnap = await F.getDoc(F.doc(db(), "chats", conv.conversationId));
          if (!chatSnap.exists()) { toast("Send a first message to start this conversation, then you can schedule."); btn.disabled = false; return; }
          const t = conv.target || {};
          await F.addDoc(col(), { chatId: conv.conversationId, text, sendAt: F.Timestamp.fromDate(when), status: "scheduled", createdAt: F.serverTimestamp(), updatedAt: F.serverTimestamp(), isGroup: t.isGroup === true, targetName: String(t.userFullname || t.name || t.groupName || "").slice(0, 80) });
          if (input) { input.value = ""; input.dispatchEvent(new Event("input", { bubbles: true })); input.style.height = "auto"; }
        }
        s.close(); toast(`Scheduled for ${when.toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}`);
        if (!existing) manager();
      } catch (err) { console.warn(err); toast(err.code === "permission-denied" ? "Could not schedule: deploy the updated firestore.rules." : "Could not schedule. Check your connection."); btn.disabled = false; }
    };
  }

  async function manager() {
    const s = sheet("Scheduled messages", `<div class="nf-note">Messages are sent while NetChat is open. If it was closed at the time, they go out when you next open it.</div><div id="nfSList" style="display:flex;flex-direction:column;gap:12px"><div class="nf-empty">${icon("hourglass_top")}Loading…</div></div>`);
    let past = [], showPast = false;
    const loadPast = async () => { try { const snap = await F.getDocs(F.query(col(), F.orderBy("updatedAt", "desc"), F.limit(20))); past = snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((x) => x.status !== "scheduled"); } catch (e) { past = []; } };
    const draw = () => {
      const up = items.filter((i) => i.status === "scheduled").sort((a, b) => ms(a.sendAt) - ms(b.sendAt));
      const card = (i) => `<div class="nf-sched-item" data-id="${esc(i.id)}"><div class="nf-sched-top">${icon(i.isGroup ? "groups" : "person")}<b>${esc(i.targetName || "Conversation")}</b><span class="nf-status ${esc(i.status)}">${esc(i.status)}</span></div><div class="nf-sched-text">${esc(i.text)}</div><div class="nf-sched-top"><span class="nf-sched-when">${icon("schedule")}${esc(fmtDT(i.sendAt))}</span>${i.status === "scheduled" && ms(i.sendAt) <= Date.now() ? `<span>sending…</span>` : ""}${i.status === "sent" && ms(i.sentAt) - ms(i.sendAt) > 120000 ? `<span>sent when app was opened</span>` : ""}</div>${i.status === "scheduled" ? `<div class="nf-sched-actions"><button class="nf-btn small" data-a="edit">${icon("edit")} Edit</button><button class="nf-btn small" data-a="time">${icon("event")} Change time</button><button class="nf-btn small danger" data-a="cancel">${icon("cancel")} Cancel</button></div>` : `<div class="nf-sched-actions"><button class="nf-btn small" data-a="del">${icon("delete")} Remove from list</button></div>`}</div>`;
      $("#nfSList", s.root).innerHTML = (up.length ? `<div class="nf-section-title">Upcoming · ${up.length}</div>${up.map(card).join("")}` : `<div class="nf-empty">${icon("schedule_send")}No scheduled messages.<br>Write a message, then press and hold the send button.</div>`)
        + (showPast ? (past.length ? `<div class="nf-section-title">Recent</div>${past.map(card).join("")}` : `<div class="nf-note">Nothing sent or cancelled recently.</div>`) : `<button class="nf-btn small" style="align-self:center" data-a="past">Show sent &amp; cancelled</button>`);
    };
    draw();
    const redraw = () => draw(); window.addEventListener("nf:sched", redraw);
    const oc = s.close; s.close = () => { window.removeEventListener("nf:sched", redraw); oc(); }; $(".nf-x", s.root).onclick = s.close;
    s.root.addEventListener("click", async (e) => {
      const b = e.target.closest("[data-a]"); if (!b) return;
      if (b.dataset.a === "past") { b.disabled = true; await loadPast(); showPast = true; return draw(); }
      const id = b.closest(".nf-sched-item")?.dataset.id, it = [...items, ...past].find((x) => x.id === id);
      if (!it) return;
      try {
        if (b.dataset.a === "edit" || b.dataset.a === "time") { s.close(); dialog(it); }
        if (b.dataset.a === "cancel") { if (!confirm("Cancel this scheduled message? It will not be sent.")) return; await F.updateDoc(F.doc(col(), id), { status: "cancelled", updatedAt: F.serverTimestamp() }); items = items.filter((x) => x.id !== id); updateBadge(); showPast = false; draw(); toast("Scheduled message cancelled"); }
        if (b.dataset.a === "del") { await F.deleteDoc(F.doc(col(), id)); past = past.filter((x) => x.id !== id); draw(); }
      } catch (err) { console.warn(err); toast("That didn’t work. Check your connection and try again."); }
    });
  }
  return { start, dialog, manager };
})();

/* ----- long-press on the send button: Send options sheet ----- */
function initSendMenu() {
  const btn = $("#sendMsgBtn"); if (!btn || btn.dataset.nfBound) return; btn.dataset.nfBound = "1";
  let timer = null, fired = false, sx = 0, sy = 0;
  const cancel = () => { clearTimeout(timer); btn.classList.remove("nf-pressing"); };
  btn.addEventListener("pointerdown", (e) => { if (e.button > 0) return; fired = false; sx = e.clientX; sy = e.clientY; btn.classList.add("nf-pressing"); clearTimeout(timer); timer = setTimeout(() => { fired = true; btn.classList.remove("nf-pressing"); try { navigator.vibrate?.(15); } catch { /* ignore */ } openSendOptions(); }, 520); });
  btn.addEventListener("pointermove", (e) => { if (Math.hypot(e.clientX - sx, e.clientY - sy) > 12) cancel(); });
  ["pointerup", "pointerleave", "pointercancel"].forEach((t) => btn.addEventListener(t, cancel));
  btn.addEventListener("contextmenu", (e) => e.preventDefault());
  // swallow the click that follows a long press so the message is NOT sent
  btn.addEventListener("click", (e) => { if (fired) { e.preventDefault(); e.stopImmediatePropagation(); fired = false; } }, true);
}
function openSendOptions() {
  const s = sheet("Send options", `<button class="nf-row" data-a="sched"><span class="material-symbols-outlined">schedule_send</span><span><strong>Schedule message</strong><small>Choose a date and time to deliver this message</small></span></button>
    <button class="nf-row" data-a="exp"><span class="material-symbols-outlined">timer</span><span><strong>Set message expiration</strong><small>This message disappears for both of you after a time you choose</small></span></button>
    <button class="nf-row" data-a="list"><span class="material-symbols-outlined">event_upcoming</span><span><strong>Scheduled messages</strong><small>Edit, reschedule or cancel</small></span></button>`);
  s.root.addEventListener("click", (e) => { const b = e.target.closest("[data-a]"); if (!b) return; s.close(); ({ sched: () => Sched.dialog(), exp: () => Expiry.openPicker(), list: () => Sched.manager() })[b.dataset.a]?.(); });
}

/* =====================================================================
   5. MESSAGE TRANSLATION  (MyMemory — free, third-party, no key)
   ===================================================================== */
const Translate = (() => {
  const LANGS = [["en", "English"], ["ig", "Igbo"], ["yo", "Yoruba"], ["ha", "Hausa"], ["sw", "Swahili"], ["es", "Spanish", "Español"], ["fr", "French", "Français"], ["pt", "Portuguese", "Português"], ["ar", "Arabic", "العربية"], ["zh-CN", "Chinese (Simplified)", "中文"], ["zh-TW", "Chinese (Traditional)", "繁體中文"], ["de", "German", "Deutsch"], ["it", "Italian", "Italiano"], ["ja", "Japanese", "日本語"], ["ko", "Korean", "한국어"], ["ru", "Russian", "Русский"], ["hi", "Hindi", "हिन्दी"], ["bn", "Bengali", "বাংলা"], ["ur", "Urdu", "اردو"], ["tr", "Turkish", "Türkçe"], ["nl", "Dutch", "Nederlands"], ["pl", "Polish", "Polski"], ["uk", "Ukrainian", "Українська"], ["vi", "Vietnamese", "Tiếng Việt"], ["th", "Thai", "ไทย"], ["id", "Indonesian", "Bahasa Indonesia"], ["ms", "Malay", "Bahasa Melayu"], ["tl", "Filipino", "Filipino"], ["el", "Greek", "Ελληνικά"], ["he", "Hebrew", "עברית"], ["fa", "Persian", "فارسی"], ["sv", "Swedish", "Svenska"], ["da", "Danish", "Dansk"], ["no", "Norwegian", "Norsk"], ["fi", "Finnish", "Suomi"], ["cs", "Czech", "Čeština"], ["ro", "Romanian", "Română"], ["hu", "Hungarian", "Magyar"], ["am", "Amharic", "አማርኛ"], ["zu", "Zulu", "isiZulu"], ["xh", "Xhosa", "isiXhosa"], ["af", "Afrikaans", "Afrikaans"], ["so", "Somali", "Soomaali"], ["rw", "Kinyarwanda", "Kinyarwanda"], ["sn", "Shona", "chiShona"], ["ta", "Tamil", "தமிழ்"], ["te", "Telugu", "తెలుగు"]];
  const name = (c) => (LANGS.find((l) => l[0] === c) || [c, c])[1];
  const mem = new Map();
  const cacheKey = (t, l) => { let h = 5381; for (let i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) | 0; return `${l}:${t.length}:${h}`; };
  function cacheGet(k) { if (mem.has(k)) return mem.get(k); const c = store.get("nf:tr", {}); return c[k]?.t || null; }
  function cacheSet(k, t) { mem.set(k, t); const c = store.get("nf:tr", {}); c[k] = { t, at: Date.now() }; const keys = Object.keys(c); if (keys.length > 600) keys.sort((a, b) => c[a].at - c[b].at).slice(0, keys.length - 600).forEach((x) => delete c[x]); store.set("nf:tr", c); }
  const decode = (s) => new DOMParser().parseFromString(String(s), "text/html").documentElement.textContent || "";
  function chunks(text) {
    const out = [], size = (v) => new TextEncoder().encode(v).length; let cur = "";
    for (const piece of text.split(/(?<=[\s.!?。！？])/u)) {
      if (cur && size(cur + piece) > 450) { out.push(cur); cur = ""; }
      if (size(piece) <= 450) { cur += piece; continue; }
      for (const ch of piece) { if (size(cur + ch) > 450) { out.push(cur); cur = ""; } cur += ch; }
    }
    if (cur.trim()) out.push(cur);
    return out;
  }
  async function one(q, lang) {
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 12000);
    try {
      const r = await fetch(`https://api.mymemory.translated.net/get?q=${encodeURIComponent(q)}&langpair=${encodeURIComponent("Autodetect|" + lang)}`, { signal: ctl.signal });
      if (!r.ok) throw Object.assign(new Error("Translation service error " + r.status), { code: r.status === 429 ? "quota" : "http" });
      const j = await r.json(), status = Number(j.responseStatus), out = j.responseData?.translatedText || "";
      if (j.quotaFinished || /MYMEMORY WARNING|YOU USED ALL AVAILABLE FREE TRANSLATIONS/i.test(out)) throw Object.assign(new Error("quota"), { code: "quota" });
      if (/DISTINCT LANGUAGES/i.test(out)) throw Object.assign(new Error("same"), { code: "same" });
      if (status !== 200 || !out) throw Object.assign(new Error(typeof j.responseDetails === "string" && j.responseDetails ? j.responseDetails : "No translation returned"), { code: status === 400 ? "unsupported" : "http" });
      return decode(out);
    } catch (e) { if (e.name === "AbortError") throw Object.assign(new Error("timeout"), { code: "timeout" }); if (e instanceof TypeError) throw Object.assign(new Error("network"), { code: "network" }); throw e; }
    finally { clearTimeout(t); }
  }
  async function translateText(text, lang) {
    const k = cacheKey(text, lang), hit = cacheGet(k); if (hit) return hit;
    const parts = []; for (const c of chunks(text)) parts.push(await one(c, lang));
    const res = parts.join(" ").trim(); cacheSet(k, res); return res;
  }
  const reason = (e) => ({ quota: "The free translation limit has been reached for now. Try again later.", same: "This message is already in that language.", unsupported: "That language pair isn’t supported for this message.", timeout: "The translation service took too long. Try again.", network: "You appear to be offline, or the translation service can’t be reached.", empty: "The translation service returned nothing for this message." })[e.code] || "Translation failed. Please try again.";

  /* ----- presentation layer -----
     Translation never touches Firestore or the stored message. It swaps the visible text of the bubble
     (`.msg-text`) in place, keeps the exact original markup on the element, and shows one small control
     line under the text. The chat re-renders its bubbles on every snapshot, so the state below is
     re-applied after each render ("netchat:messages-rendered"). */
  const STATE = new Map();                       // messageId -> { lang, original, status: loading|ok|error, text, err, token }
  let seq = 0;
  const rowOf = (id) => $(`#chatMessagesBody [data-message-id="${CSS.escape(id)}"]`);
  const textEl = (row) => row && $(".msg-text:not(.msg-deleted)", row);
  function barOf(row, p) {
    let b = $(".nf-tl-bar", row);
    if (!b) { b = document.createElement("div"); b.className = "nf-tl-bar"; p.insertAdjacentElement("afterend", b); }
    return b;
  }
  function restore(id) {
    const row = rowOf(id); if (!row) return;
    const p = textEl(row);
    if (p && "__nfOrig" in p) { p.innerHTML = p.__nfOrig; delete p.__nfOrig; p.removeAttribute("lang"); }
    $(".nf-tl-bar", row)?.remove(); row.classList.remove("nf-translated");
    $$(".read-more-btn", row).forEach((x) => x.removeAttribute("hidden"));
  }
  function paint(id) {
    const st = STATE.get(id), row = rowOf(id); if (!st || !row) return;
    const p = textEl(row); if (!p) return;
    if (!("__nfOrig" in p)) p.__nfOrig = p.innerHTML;          // exact original markup, captured once per render
    const b = barOf(row, p);
    b.className = "nf-tl-bar" + (st.status === "error" ? " error" : st.status === "loading" ? " loading" : "");
    if (st.status === "ok") {
      if (st.orig) { p.innerHTML = p.__nfOrig; p.removeAttribute("lang"); row.classList.remove("nf-translated"); }
      else { p.textContent = st.text; p.setAttribute("lang", st.lang); row.classList.add("nf-translated"); }
      b.innerHTML = `<span class="nf-tl-lang">${icon("translate")}${esc(name(st.lang))}</span><button type="button" data-t="orig">${st.orig ? "Show translation" : "Show original"}</button><button type="button" data-t="change">Change language</button>`;
    } else if (st.status === "loading") {
      p.innerHTML = p.__nfOrig; row.classList.remove("nf-translated");
      b.innerHTML = `<span class="nf-spin" aria-hidden="true"></span><span>Translating to ${esc(name(st.lang))}…</span>`;
    } else {
      p.innerHTML = p.__nfOrig; row.classList.remove("nf-translated");
      b.innerHTML = `<span class="nf-tl-err">${icon("error")}${esc(st.err)}</span><button type="button" data-t="retry">Try again</button><button type="button" data-t="change">Change language</button><button type="button" data-t="hide">Dismiss</button>`;
    }
    $$(".read-more-btn", row).forEach((x) => st.status === "ok" && !st.orig ? x.setAttribute("hidden", "") : x.removeAttribute("hidden"));
    b.onclick = (e) => {
      const a = e.target.closest("[data-t]")?.dataset.t; if (!a) return; e.stopPropagation();
      if (a === "orig") { st.orig = !st.orig; paint(id); }
      else if (a === "hide") { skip.add(id); STATE.delete(id); restore(id); }
      else if (a === "change") pickLang(id, st.original, st.lang);
      else if (a === "retry") run(id, st.original, st.lang);
    };
  }
  async function run(id, original, lang) {
    store.set("nf:lang", lang);
    const token = ++seq; STATE.set(id, { lang, original, status: "loading", token }); paint(id);
    try {
      const t = await translateText(original, lang);
      if (!t || !t.trim()) throw Object.assign(new Error("empty"), { code: "empty" });
      if (STATE.get(id)?.token !== token) return;            // a newer request replaced this one
      STATE.set(id, { lang, original, status: "ok", text: t, token }); paint(id);
    } catch (e) {
      if (STATE.get(id)?.token !== token) return;
      console.warn("Translate:", e.code || e);
      STATE.set(id, { lang, original, status: "error", code: e.code, err: reason(e), token }); paint(id);
    }
  }
  function pickLang(id, text, current) {
    const last = current || store.get("nf:lang", "en");
    const s = sheet("Translate message", `<div class="nf-note">Translation is shown only to you. The original message is never changed and nothing is sent to the chat.</div><label class="nf-field"><input id="nfLangQ" type="search" placeholder="Search languages" autocomplete="off"></label><label class="nf-auto" style="display:flex;gap:8px;align-items:center;margin:8px 0"><input id="nfAuto" type="checkbox" ${auto()?.on ? "checked" : ""}><span>Automatically translate incoming messages</span></label><div class="nf-lang-list" id="nfLangList"></div><div class="nf-note">Powered by the free <b>MyMemory</b> service. Quality varies, especially for Igbo, Yoruba and Hausa, and there is a daily free limit.</div>`);
    const draw = (q = "") => { const f = LANGS.filter((l) => (l[1] + " " + (l[2] || "") + " " + l[0]).toLowerCase().includes(q.toLowerCase())); $("#nfLangList", s.root).innerHTML = f.length ? f.map((l) => `<button type="button" class="nf-lang ${l[0] === last ? "on" : ""}" data-c="${esc(l[0])}"><span>${esc(l[1])}</span>${l[2] && l[2] !== l[1] ? `<small>${esc(l[2])}</small>` : ""}</button>`).join("") : `<div class="nf-empty">No language matches “${esc(q)}”.</div>`; };
    draw(); $("#nfLangQ", s.root).oninput = (e) => draw(e.target.value.trim());
    setTimeout(() => $("#nfLangQ", s.root)?.focus(), 80);
    s.root.addEventListener("click", (e) => { const b = e.target.closest("[data-c]"); if (!b) return; const on = $("#nfAuto", s.root).checked; store.set("nf:auto", { on, lang: b.dataset.c }); pauseUntil = 0; queue.length = 0; s.close(); skip.delete(id); previews(); if (!on) [...STATE.keys()].forEach((k) => { STATE.delete(k); restore(k); }); run(id, text, b.dataset.c).then(() => on && collect()); });
    $("#nfAuto", s.root).onchange = (e) => { if (!e.target.checked) { store.set("nf:auto", { on: false }); queue.length = 0; } };
  }
  function open(id, text) {
    text = String(text || "").trim();
    if (!text) return toast("There is no text to translate");
    if (!store.get("nf:trOk", false)) {
      const s = sheet("Before you translate", `<div class="nf-warn">To translate, the message text is sent to <b>MyMemory</b> (api.mymemory.translated.net), a free third-party translation service. NetChat does not send the sender’s name or any other chat data. Translations are not stored in your chat.</div><div class="nf-actions"><button class="nf-btn" data-x>Cancel</button><button class="nf-btn primary" id="nfTrOk">Continue</button></div>`);
      $("[data-x]", s.root).onclick = s.close; $("#nfTrOk", s.root).onclick = () => { store.set("nf:trOk", true); s.close(); pickLang(id, text); };
      return;
    }
    pickLang(id, text);
  }
  /* ----- automatic translation (private and group chats) ----- */
  const skip = new Set(), queue = []; let busy = false, pauseUntil = 0;
  const auto = () => store.get("nf:auto", null);
  function collect(e) {
    if (!auto()?.on) return;
    const docs = new Map((e?.detail?.snapshot?.docs || window.currentChatSnapshotDocs || []).map((d) => [d.id, d.data()]));
    $$("#chatMessagesBody .msg-row.incoming[data-message-id]").slice(-30).forEach((row) => {
      const id = row.dataset.messageId, p = textEl(row);
      if (!p || STATE.has(id) || skip.has(id) || queue.some((q) => q.id === id)) return;
      const text = String(docs.get(id)?.text || p.textContent).trim();
      if (/\p{L}{2}/u.test(text)) queue.push({ id, text });
    });
    drain();
  }
  async function drain() {
    if (busy) return; busy = true;
    while (queue.length && auto()?.on && Date.now() >= pauseUntil) {
      const { id, text } = queue.shift(), lang = auto().lang;
      if (!rowOf(id) || STATE.has(id)) continue;
      await run(id, text, lang);
      const st = STATE.get(id); if (!st) continue;
      if (st.code === "quota") pauseUntil = Date.now() + 3600000;
      else if (st.code === "network" || st.code === "timeout") pauseUntil = Date.now() + 30000;
      else if (st.code === "same" || (st.status === "ok" && st.text.trim().toLowerCase() === text.toLowerCase())) { cacheSet(cacheKey(text, lang), text); skip.add(id); STATE.delete(id); restore(id); }
    }
    busy = false;
  }
  window.addEventListener("netchat:messages-rendered", collect);
  window.addEventListener("netchat:chat-closed", () => { queue.length = 0; skip.clear(); });
  window.addEventListener("online", () => { pauseUntil = 0; collect(); previews(); });
  let previewing = false, again = false;
  async function previews() {
    if (previewing) { again = true; return; }
    previewing = true;
    do {
      again = false;
      for (const el of $$("#chatList [data-tr-preview]")) {
        const p = auto(), want = p?.on ? p.lang : "", text = el.dataset.trPreview;
        if ((el.dataset.trDone || "") === want) continue;
        if (!want || !/\p{L}{2}/u.test(text)) { if (el.dataset.trDone) el.textContent = text; el.dataset.trDone = want; continue; }
        if (Date.now() < pauseUntil && !cacheGet(cacheKey(text, want))) continue;
        try { el.textContent = await translateText(text, want); }
        catch (e) { el.textContent = text; if (e.code === "quota") pauseUntil = Date.now() + 3600000; else if (e.code === "network" || e.code === "timeout") { pauseUntil = Date.now() + 30000; continue; } }
        el.dataset.trDone = want;
      }
    } while (again);
    previewing = false;
  }
  const list = document.getElementById("chatList");
  if (list) new MutationObserver(previews).observe(list, { childList: true, subtree: true });
  previews();
  function setAuto(on, lang) {
    store.set("nf:auto", { on, lang }); store.set("nf:lang", lang); if (on) store.set("nf:trOk", true);
    queue.length = 0; pauseUntil = 0; skip.clear();
    [...STATE.keys()].forEach((k) => { STATE.delete(k); restore(k); });
    collect(); previews();
  }
  function settings() {
    const p = auto() || { on: false, lang: store.get("nf:lang", "en") };
    const s = sheet("Translation", `<div class="nf-note">When on, incoming message text is sent to <b>MyMemory</b>, a free third-party service. Originals are never changed. Saved on this device.</div><label style="display:flex;gap:8px;align-items:center;margin:12px 0"><input type="checkbox" data-on ${p.on ? "checked" : ""}><span>Translate incoming messages automatically</span></label><label class="nf-field"><span>Preferred language</span><select data-lang style="width:100%;padding:10px;border-radius:10px;background:#111826;color:#fff">${LANGS.map((l) => `<option value="${esc(l[0])}" ${l[0] === p.lang ? "selected" : ""}>${esc(l[1])}</option>`).join("")}</select></label>`);
    s.root.addEventListener("change", () => setAuto($("[data-on]", s.root).checked, $("[data-lang]", s.root).value));
  }
  document.addEventListener("click", (e) => { if (e.target.closest("[data-nf-translation]")) settings(); }, true);
  window.netChatTranslate = open;
  window.addEventListener("netchat:messages-rendered", () => STATE.forEach((v, id) => paint(id)));
  window.addEventListener("netchat:chat-closed", () => STATE.clear());
  return { translateText, LANGS, settings, setAuto, getAuto: () => auto() || { on: false, lang: store.get("nf:lang", "en") } };
})();
window.NFTranslate = Translate;


/* =====================================================================
   1b. SEARCH WITHIN CONVERSATION (chat menu → Search): inline WhatsApp-style bar at the top of the open chat.
   Separate from the Advanced Search screen. Searches only the open conversation. NetChat's message listener loads the
   whole conversation, so every message that is shown in the chat is searched; hidden/deleted/cleared/expired ones are not.
   ===================================================================== */
const Inline = (() => {
  let bar = null, hits = [], idx = -1, term = "", deb = null, searched = 0, cfg = null;
  // cfg lets other screens (channels) reuse this same search bar + engine on their own list of rows.
  const body = () => (cfg?.root ? cfg.root() : null) || $("#chatMessagesBody");
  const ROWS = () => cfg?.rows || ".msg-row[data-message-id]", ROWID = (r) => (cfg?.id ? cfg.id(r) : r.dataset.messageId), TEXTSEL = () => cfg?.text || ".msg-text:not(.msg-deleted)";
  const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  function clearMarks() {
    const b = body(); if (!b) return;
    $$("mark.nf-hl", b).forEach((m) => { const par = m.parentNode; if (!par) return; par.replaceChild(document.createTextNode(m.textContent), m); par.normalize(); });
    $$(".nf-inl-row", b).forEach((r) => r.classList.remove("nf-inl-row"));
    hits = []; idx = -1;
  }
  function markNode(node, re) {
    const text = node.nodeValue; re.lastIndex = 0; let m, last = 0, out = null, made = [];
    while ((m = re.exec(text))) {
      if (!m[0]) { re.lastIndex++; continue; }
      out = out || document.createDocumentFragment();
      if (m.index > last) out.appendChild(document.createTextNode(text.slice(last, m.index)));
      const mk = document.createElement("mark"); mk.className = "nf-hl"; mk.textContent = m[0]; out.appendChild(mk); made.push(mk); last = m.index + m[0].length;
    }
    if (!out) return made;
    if (last < text.length) out.appendChild(document.createTextNode(text.slice(last)));
    node.parentNode.replaceChild(out, node); return made;
  }
  function scan(keepId) {
    clearMarks();
    const b = body(); if (!b) return paint();
    searched = $$(ROWS(), b).length;
    if (term) {
      const re = new RegExp(reEsc(term), "gi");
      $$(ROWS(), b).forEach((row) => {
        const marks = [];
        $$(TEXTSEL(), row).forEach((el) => {
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT), nodes = []; let n; while ((n = walker.nextNode())) nodes.push(n);
          nodes.forEach((nd) => marks.push(...markNode(nd, re)));
        });
        if (marks.length) hits.push({ id: ROWID(row), row, marks });
      });
      if (hits.length) { idx = Math.max(0, keepId ? hits.findIndex((h) => h.id === keepId) : 0); }
    }
    paint(!keepId);
  }
  function paint(scroll) {
    if (!bar) return;
    const cnt = $("#nfInlCount", bar), info = $("#nfInlInfo", bar);
    $$("mark.nf-hl.cur", body()).forEach((m) => m.classList.remove("cur"));
    $$(".nf-inl-row", body()).forEach((r) => r.classList.remove("nf-inl-row"));
    $("#nfInlUp", bar).disabled = $("#nfInlDown", bar).disabled = hits.length < 2;
    bar.classList.toggle("none", !!term && !hits.length);
    if (!term) { cnt.textContent = ""; info.textContent = cfg?.hint || "Type to search this conversation"; return; }
    if (!hits.length) { cnt.textContent = "0 results"; info.textContent = `No match ${cfg?.where || "in this conversation"} (${searched} ${cfg?.noun || "message"}${searched === 1 ? "" : "s"} searched)`; return; }
    const h = hits[idx]; h.marks.forEach((m) => m.classList.add("cur")); h.row.classList.add("nf-inl-row");
    cnt.textContent = `${idx + 1} of ${hits.length}`;
    if (cfg?.info) { info.textContent = cfg.info(h) || ""; info.title = `${searched} ${cfg.noun || "message"}s searched`; if (scroll !== false) h.row.scrollIntoView({ block: "center", behavior: "smooth" }); return; }
    const doc = (window.currentChatSnapshotDocs || []).find((d) => d.id === h.id), data = doc?.data?.() || {}, when = ms(data.timestamp);
    const who = data.senderId === me() ? "You" : ($(".msg-sender-name", h.row)?.textContent || $("#chatUserName")?.textContent || "");
    info.textContent = `${when ? fmtDT(when) : ""}${who ? " · " + who : ""}`; info.title = `${searched} messages in this conversation searched`;
    if (scroll !== false) h.row.scrollIntoView({ block: "center", behavior: "smooth" });
  }
  function step(d) {
    if (!hits.length) return;
    idx = (idx + d + hits.length) % hits.length;     // wraps: after the last result comes the first, and vice-versa
    paint(true);
  }
  function open(ctx) {
    if (!ctx) { const conv = window.netChatGetActiveConversation?.(); if (!conv?.conversationId) return toast("Open a conversation first"); }
    if (bar) { $("#nfInlQ", bar)?.focus(); return; }
    cfg = ctx || null;
    Search.close?.();
    bar = document.createElement("div"); bar.className = "nf-inl"; bar.setAttribute("role", "search"); bar.setAttribute("aria-label", "Search in this conversation");
    bar.innerHTML = `<div class="nf-inl-row1"><button type="button" class="nf-inl-btn" id="nfInlBack" aria-label="Close search">${icon("arrow_back")}</button>
      <div class="nf-inl-field">${icon("search")}<input id="nfInlQ" type="search" placeholder="Search in this chat" autocomplete="off" enterkeyhint="search" aria-label="Search in this conversation"><button type="button" class="nf-inl-clear" id="nfInlClr" aria-label="Clear search" hidden>${icon("close")}</button></div></div>
      <div class="nf-inl-row2"><span class="nf-inl-info" id="nfInlInfo" aria-live="polite"></span><span class="nf-inl-count" id="nfInlCount" aria-live="polite"></span>
      <button type="button" class="nf-inl-btn sq" id="nfInlUp" aria-label="Previous result" disabled>${icon("keyboard_arrow_up")}</button><button type="button" class="nf-inl-btn sq" id="nfInlDown" aria-label="Next result" disabled>${icon("keyboard_arrow_down")}</button></div>`;
    (cfg?.after ? cfg.after() : ($(".chat-header") || $("#chatScreen"))).after(bar);
    const q = $("#nfInlQ", bar);
    q.addEventListener("input", () => { $("#nfInlClr", bar).hidden = !q.value; clearTimeout(deb); deb = setTimeout(() => { term = q.value.trim(); scan(); }, 120); });
    q.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); clearTimeout(deb); if (q.value.trim() !== term) { term = q.value.trim(); scan(); } else step(e.shiftKey ? -1 : 1); } if (e.key === "Escape") close(); });
    $("#nfInlClr", bar).onclick = () => { q.value = ""; $("#nfInlClr", bar).hidden = true; term = ""; scan(); q.focus(); };
    $("#nfInlUp", bar).onclick = () => step(-1); $("#nfInlDown", bar).onclick = () => step(1);
    $("#nfInlBack", bar).onclick = close;
    if (cfg?.placeholder) { q.placeholder = cfg.placeholder; q.setAttribute("aria-label", cfg.placeholder); }
    term = ""; paint(); setTimeout(() => q.focus(), 60);
  }
  function close() { clearTimeout(deb); clearMarks(); bar?.remove(); bar = null; term = ""; cfg = null; }
  // the chat re-renders on every new/changed message: re-apply highlights and keep the current result
  window.addEventListener("netchat:messages-rendered", () => { if (bar && term) { const keep = hits[idx]?.id; scan(keep || undefined); } else if (bar) scan(); });
  window.addEventListener("netchat:chat-closed", close);
  window.addEventListener("netchat:conversation-opened", close);
  return { open, close, isOpen: () => !!bar };
})();
window.NFInlineSearch = Inline;

/* =====================================================================
   1. ADVANCED MESSAGE SEARCH  (upgrades the existing Search entry points)
   Limits (free infrastructure): Firestore has no full-text search. "This chat" searches the messages already loaded
   in the open conversation (0 extra reads). "All chats" reads the NEWEST messages of each chat in small pages
   (bounded) and matches keywords on your device; "Load more" goes further back. It is therefore not a full-history index.
   ===================================================================== */
const Search = (() => {
  const PAGE = 25, MAX_CHATS = 15;
  let root = null, st = null;
  const names = new Map();
  async function nameOf(uid) {
    if (!uid) return "Unknown";
    if (uid === me()) return "You";
    if (names.has(uid)) return names.get(uid);
    let n = "NetChat user";
    try { const s = await F.getDoc(F.doc(db(), "user", uid)); if (s.exists()) n = s.data().userFullname || n; } catch { /* keep default */ }
    names.set(uid, n); return n;
  }
  const kindsOf = (m) => {
    const k = new Set(); const media = Array.isArray(m.media) ? m.media : [];
    if (m.text) k.add("text");
    if (/https?:\/\/\S+/i.test(m.text || "")) k.add("link");
    media.forEach((a) => { const t = String(a.resourceType || a.type || a.mime || "").toLowerCase(); if (t.includes("image")) k.add("photo"); else if (t.includes("video")) k.add("video"); else if (t.includes("audio")) k.add("audio"); else k.add("doc"); });
    return k;
  };
  const kindLabel = { text: ["notes", "Text"], photo: ["image", "Photo"], video: ["videocam", "Video"], doc: ["description", "Document"], link: ["link", "Link"], audio: ["mic", "Voice"] };
  const parseDay = (q) => { let m = q.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/); if (m) return new Date(+m[1], +m[2] - 1, +m[3]); m = q.match(/^(\d{1,2})[\/.](\d{1,2})[\/.](\d{4})$/); if (m) return new Date(+m[3], +m[2] - 1, +m[1]); if (/^today$/i.test(q)) { const d = new Date(); d.setHours(0, 0, 0, 0); return d; } if (/^yesterday$/i.test(q)) { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - 1); return d; } return null; };

  function visibleMsg(m, chat) {
    if (m.deleted === true || m.type === "system") return false;
    if (Array.isArray(m.hiddenFor) && m.hiddenFor.includes(me())) return false;
    const exp = ms(m.expiresAt); if (exp && exp <= Date.now()) return false;
    const cl = ms(chat?.clearedFor?.[me()]); if (cl && ms(m.timestamp) <= cl) return false;
    return true;
  }
  async function matches(m, chat, convName, id) {
    if (!visibleMsg(m, chat)) return null;
    const t = ms(m.timestamp);
    if (st.from && t < st.from) return null;
    if (st.to && t > st.to) return null;
    if (st.person && m.senderId !== st.person) return null;
    const kinds = kindsOf(m);
    if (st.type !== "all" && !kinds.has(st.type)) return null;
    const media = Array.isArray(m.media) ? m.media : [];
    const hay = ((m.text || "") + " " + media.map((a) => a.fileName || a.name || "").join(" ")).toLowerCase();
    const sender = await nameOf(m.senderId);
    if (st.terms.length) {
      const hs = hay + " " + sender.toLowerCase();
      if (!st.terms.every((w) => hs.includes(w))) return null;
    } else if (st.type === "all" && !st.person && !st.from && !st.to) return null;   // nothing to search for yet
    return { id, conv: chat?.__id, convName, isGroup: !!chat?.isGroup || /group/i.test(chat?.type || ""), sender, senderId: m.senderId, ts: t, text: m.text || "", media, kinds: [...kinds] };
  }

  async function chatsList() {
    if (st.chats) return st.chats;
    const cards = $$("#chatList .chat-card[data-conversation-id]"), nameById = new Map(cards.map((c) => [c.dataset.conversationId, { n: $("h3", c)?.textContent || "Chat", g: c.dataset.isGroup === "true" }]));
    let docs = [];
    try { const snap = await F.getDocs(F.query(F.collection(db(), "chats"), F.where("participants", "array-contains", me()), F.limit(60))); docs = snap.docs.map((d) => ({ __id: d.id, ...d.data() })); st.reads += snap.size; } catch (e) { console.warn("Search chats:", e.code || e); }
    docs = docs.filter((c) => nameById.has(c.__id)).sort((a, b) => ms(b.lastMessageAt) - ms(a.lastMessageAt)).slice(0, MAX_CHATS)
      .map((c) => ({ ...c, __name: nameById.get(c.__id).n, isGroup: nameById.get(c.__id).g }));
    st.chats = docs.map((c) => ({ chat: c, cursor: null, done: false }));
    return st.chats;
  }

  async function run(more = false) {
    if (!root) return;
    const q = $("#nfQ", root).value.trim();
    const day = parseDay(q);
    st.terms = day ? [] : q.toLowerCase().split(/\s+/).filter(Boolean);
    const fromV = $("#nfFrom", root).value, toV = $("#nfTo", root).value;
    st.from = day ? day.getTime() : fromV ? new Date(fromV + "T00:00:00").getTime() : 0;
    st.to = day ? day.getTime() + 86400e3 - 1 : toV ? new Date(toV + "T23:59:59.999").getTime() : 0;
    st.person = $("#nfPerson", root).value || "";
    const res = $("#nfRes", root);
    const active = st.terms.length || st.type !== "all" || st.person || st.from || st.to;
    if (!active) { st.results = []; st.chats = null; return renderHistory(); }
    const token = ++st.token;
    if (!more) { st.results = []; st.chats = null; st.reads = 0; res.innerHTML = `<div class="nf-empty"><span class="nf-spin"></span>Searching…</div>`; }
    try {
      if (st.scope === "chat") {
        const conv = window.netChatGetActiveConversation?.() || {}, docs = window.currentChatSnapshotDocs || [];
        const chat = { __id: conv.conversationId, isGroup: conv.target?.isGroup, ...(conv.chatData || {}) };
        const cn = conv.target?.userFullname || conv.target?.name || "This chat", out = [];
        for (const d of docs) { const r = await matches(d.data(), chat, cn, d.id); if (r) out.push(r); }
        st.results = out.sort((a, b) => b.ts - a.ts); st.hasMore = false; st.note = `Searched the ${docs.length} messages loaded in this chat — no extra reads.`;
      } else {
        const list = await chatsList(); const fresh = [];
        const pool = list.filter((c) => !c.done); let i = 0;
        const worker = async () => {
          while (i < pool.length) {
            const c = pool[i++];
            try {
              const cons = [F.orderBy("timestamp", "desc")]; if (c.cursor) cons.push(F.startAfter(c.cursor));
              if (st.to) cons.unshift(F.where("timestamp", "<=", new Date(st.to)));
              if (st.from) cons.unshift(F.where("timestamp", ">=", new Date(st.from)));
              const snap = await F.getDocs(F.query(F.collection(db(), "chats", c.chat.__id, "messages"), ...cons, F.limit(PAGE)));
              st.reads += snap.size; if (snap.size < PAGE) c.done = true; if (snap.size) c.cursor = snap.docs[snap.size - 1];
              for (const d of snap.docs) { const r = await matches(d.data(), c.chat, c.chat.__name, d.id); if (r) fresh.push(r); }
            } catch (e) { console.warn("Search chat failed:", e.code || e); c.done = true; }
          }
        };
        await Promise.all([worker(), worker(), worker()]);
        if (token !== st.token) return;
        st.results = [...st.results, ...fresh].sort((a, b) => b.ts - a.ts);
        st.hasMore = list.some((c) => !c.done);
        st.note = `Looked through ${list.length} recent chat${list.length === 1 ? "" : "s"} · ${st.reads} messages read so far.`;
      }
      if (token !== st.token) return;
      if (st.terms.length) saveHistory(q);
      renderResults();
    } catch (e) { console.warn("Search failed:", e); res.innerHTML = `<div class="nf-empty">${icon("wifi_off")}Search failed. Check your connection and try again.</div>`; }
  }
  const hl = (text, terms) => { const t = esc(text); if (!terms.length) return t; const re = new RegExp("(" + terms.map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/[&<>"']/g, "")).filter(Boolean).join("|") + ")", "gi"); return re.test(t) ? t.replace(re, "<mark>$1</mark>") : t; };
  function snippet(text, terms) { if (text.length <= 160) return text; const i = terms.length ? text.toLowerCase().indexOf(terms[0]) : 0; const s = Math.max(0, i - 40); return (s ? "…" : "") + text.slice(s, s + 160) + (s + 160 < text.length ? "…" : ""); }
  function renderResults() {
    const res = $("#nfRes", root), r = st.results;
    $("#nfPerson", root); fillPeople();
    if (!r.length) { res.innerHTML = `<div class="nf-empty">${icon("search_off")}No messages match.<small style="display:block;margin-top:6px">${esc(st.note || "")}</small>${st.hasMore ? `<button class="nf-btn small nf-more" id="nfMore" style="margin-top:12px">Search older messages</button>` : ""}</div>`; $("#nfMore", root)?.addEventListener("click", () => run(true)); return; }
    res.innerHTML = `<div class="nf-s-meta">${r.length} result${r.length === 1 ? "" : "s"} · ${esc(st.note || "")}</div>` + r.map((x, i) => {
      const k = x.kinds.find((z) => z !== "text" && z !== "link") || (x.kinds.includes("link") ? "link" : "text"), [ic, lb] = kindLabel[k] || kindLabel.text;
      const body = x.text ? hl(snippet(x.text, st.terms), st.terms) : esc(x.media.map((a) => a.fileName || a.name).filter(Boolean).join(", ") || lb);
      return `<button type="button" class="nf-res" data-i="${i}"><span class="nf-av">${esc((x.sender || "?").trim().charAt(0).toUpperCase())}</span><span class="nf-res-main"><span class="nf-res-top"><b>${esc(x.sender)}</b><time>${esc(fmtDT(x.ts))}</time></span><span class="nf-res-conv">${icon(x.isGroup ? "groups" : "chat")}${esc(x.convName)}${k !== "text" ? ` · <span class="nf-kind">${icon(ic)}${lb}</span>` : ""}</span><span class="nf-res-text">${body}</span></span></button>`;
    }).join("") + (st.hasMore ? `<button class="nf-btn small nf-more" id="nfMore">Search older messages</button>` : `<div class="nf-s-meta" style="text-align:center">End of searchable messages.</div>`);
    $("#nfMore", root)?.addEventListener("click", (e) => { e.currentTarget.disabled = true; run(true); });
  }
  function fillPeople() {
    const sel = $("#nfPerson", root), cur = sel.value, seen = new Map(); st.results.forEach((x) => seen.set(x.senderId, x.sender));
    st.people.forEach((v, k) => seen.set(k, v));
    seen.forEach((v, k) => st.people.set(k, v));
    sel.innerHTML = `<option value="">Anyone</option>` + [...st.people].sort((a, b) => a[1].localeCompare(b[1])).map(([k, v]) => `<option value="${esc(k)}">${esc(v)}</option>`).join(""); sel.value = cur;
  }
  const hist = () => store.get("nf:searchHist", []);
  function saveHistory(q) { if (!q) return; const h = [q, ...hist().filter((x) => x.toLowerCase() !== q.toLowerCase())].slice(0, 10); store.set("nf:searchHist", h); }
  function renderHistory() {
    const h = hist(), res = $("#nfRes", root);
    res.innerHTML = `<div class="nf-s-meta">${st.scope === "chat" ? "Searching this conversation. Try a word, a sender’s name, or a date like 2026-12-25." : "Searching your recent conversations. Try a word, a sender’s name, or a date like 2026-12-25."}<br><b>How it works:</b> NetChat runs on Firebase’s free plan, which has no full-text search. Results come from the newest messages in your chats (use “Search older messages” to go deeper), matched on this device.</div>` +
      (h.length ? `<div class="nf-section-title" style="display:flex;justify-content:space-between;align-items:center">Recent searches<button class="nf-btn small" id="nfClearH" style="min-height:28px">Clear</button></div>${h.map((x, i) => `<button type="button" class="nf-hist" data-h="${i}">${icon("history")}<span>${esc(x)}</span></button>`).join("")}` : "");
    $("#nfClearH", root)?.addEventListener("click", () => { store.set("nf:searchHist", []); renderHistory(); });
    $$("[data-h]", res).forEach((b) => b.addEventListener("click", () => { $("#nfQ", root).value = hist()[+b.dataset.h]; run(); }));
  }

  async function jump(r) {
    close();
    const conv = window.netChatGetActiveConversation?.()?.conversationId;
    const find = () => $(`#chatMessagesBody [data-message-id="${CSS.escape(r.id)}"]`);
    const go = async () => { for (let i = 0; i < 25; i++) { const row = find(); if (row) { row.scrollIntoView({ block: "center", behavior: "smooth" }); row.classList.remove("nf-hit"); void row.offsetWidth; row.classList.add("nf-hit"); setTimeout(() => row.classList.remove("nf-hit"), 3000); return true; } await sleep(250); } return false; };
    if (conv === r.conv) { if (!(await go())) toast("That message is no longer available."); return; }
    $("#chatsNavBtn")?.click();
    const card = $$(".chat-card[data-conversation-id]").find((c) => c.dataset.conversationId === r.conv);
    if (!card) return toast("Couldn’t open that conversation.");
    card.click(); await sleep(400);
    if (!(await go())) toast("Opened the chat, but that message is no longer available.");
  }

  function open(opts = {}) {
    if (opts.scope === "chat") return Inline.open();   // chat-menu Search = inline bar, NOT this screen
    if (root) return $("#nfQ", root)?.focus();
    const inChat = !!window.netChatGetActiveConversation?.()?.conversationId && $("#chatScreen")?.offsetParent !== null;
    st = { scope: opts.scope === "chat" || (opts.scope !== "all" && inChat && opts.scope === "chat") ? "chat" : "all", type: "all", results: [], token: 0, reads: 0, people: new Map(), chats: null };
    if (st.scope === "chat" && !window.netChatGetActiveConversation?.()?.conversationId) st.scope = "all";
    root = document.createElement("div"); root.className = "nf-search"; root.setAttribute("role", "dialog"); root.setAttribute("aria-label", "Search messages");
    const types = [["all", "All"], ["text", "Text"], ["photo", "Photos"], ["video", "Videos"], ["doc", "Documents"], ["link", "Links"]];
    root.innerHTML = `<div class="nf-search-in"><div class="nf-s-top"><button type="button" class="nf-x" id="nfBack" aria-label="Close search">${icon("arrow_back")}</button><div class="nf-s-bar">${icon("search")}<input id="nfQ" type="search" placeholder="Search messages, people or dates" autocomplete="off" enterkeyhint="search"><button type="button" id="nfClr" aria-label="Clear" hidden>${icon("close")}</button></div></div>
      <div class="nf-s-filters"><div class="nf-s-scroll" id="nfScope"><button class="nf-chip" data-s="all">All chats</button><button class="nf-chip" data-s="chat">This chat</button></div>
      <div class="nf-s-scroll" id="nfTypes">${types.map(([k, l]) => `<button class="nf-chip ${k === "all" ? "on" : ""}" data-t="${k}">${l}</button>`).join("")}</div>
      <div class="nf-s-adv"><label>From person<select id="nfPerson"><option value="">Anyone</option></select></label><label>From date<input type="date" id="nfFrom"></label><label>To date<input type="date" id="nfTo"></label></div></div>
      <div class="nf-s-results" id="nfRes"></div></div>`;
    document.body.appendChild(root);
    const paintScope = () => $$("#nfScope .nf-chip", root).forEach((c) => { c.classList.toggle("on", c.dataset.s === st.scope); if (c.dataset.s === "chat") c.disabled = !window.netChatGetActiveConversation?.()?.conversationId; });
    paintScope();
    let deb; const go = () => { clearTimeout(deb); deb = setTimeout(() => run(), 280); };
    $("#nfQ", root).addEventListener("input", (e) => { $("#nfClr", root).hidden = !e.target.value; go(); });
    $("#nfQ", root).addEventListener("keydown", (e) => { if (e.key === "Enter") { clearTimeout(deb); run(); } });
    $("#nfClr", root).onclick = () => { $("#nfQ", root).value = ""; $("#nfClr", root).hidden = true; $("#nfQ", root).focus(); run(); };
    ["nfPerson", "nfFrom", "nfTo"].forEach((id) => $("#" + id, root).addEventListener("change", () => run()));
    $("#nfScope", root).addEventListener("click", (e) => { const b = e.target.closest("[data-s]"); if (!b || b.disabled) return; st.scope = b.dataset.s; st.chats = null; paintScope(); run(); });
    $("#nfTypes", root).addEventListener("click", (e) => { const b = e.target.closest("[data-t]"); if (!b) return; st.type = b.dataset.t; $$("#nfTypes .nf-chip", root).forEach((c) => c.classList.toggle("on", c === b)); run(); });
    $("#nfRes", root).addEventListener("click", (e) => { const b = e.target.closest(".nf-res"); if (b) jump(st.results[+b.dataset.i]); });
    $("#nfBack", root).onclick = close;
    document.addEventListener("keydown", onKey);
    renderHistory();
    setTimeout(() => $("#nfQ", root)?.focus(), 60);
  }
  const onKey = (e) => { if (e.key === "Escape") close(); };
  function close() { document.removeEventListener("keydown", onKey); root?.remove(); root = null; }
  return { open, close };
})();
window.NFSearch = Search;

/* ---------------- wiring ---------------- */
function addToolbarButtons() {
  const box = $(".search-container"); if (!box || $(".nf-sched-btn", box)) return;
  const mk = (cls, ic, label, fn) => { const b = document.createElement("button"); b.type = "button"; b.className = "nf-iconbtn " + cls; b.title = label; b.setAttribute("aria-label", label); b.innerHTML = icon(ic) + (cls.includes("sched") ? `<span class="nf-dot" hidden>0</span>` : ""); b.addEventListener("click", fn); box.appendChild(b); };
  mk("nf-sched-btn", "schedule_send", "Scheduled messages", () => Sched.manager());
}
function addMenuItem() {
  const list = $("#mainMenuView"); if (!list || $("#nfSchedMenu")) return;
  const li = document.createElement("li"); li.className = "menu-item"; li.id = "nfSchedMenu"; li.innerHTML = `${icon("schedule_send")} Scheduled messages`;
  li.addEventListener("click", () => { $("#chatDropdown")?.classList.remove("active"); Sched.manager(); });
  const search = $$(".menu-item", list).find((x) => /^\s*search\s*$/i.test(x.textContent.replace(/^[a-z_]+/i, "")) || x.textContent.trim().toLowerCase().endsWith("search"));
  search ? search.after(li) : list.appendChild(li);
}
function init() {
  addToolbarButtons(); addMenuItem(); initSendMenu();
  Folders.start(); Sched.start();
  window.addEventListener("beforeunload", () => { /* nothing to flush: all state lives in Firestore */ });
}
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
window.addEventListener("unhandledrejection", (e) => { if (String(e.reason?.stack || e.reason || "").includes("netchat-features")) { console.warn("netchat-features:", e.reason); e.preventDefault(); } });
