/* ============================================================
   NETCHAT — VERA AI  (in-app overlay, no page load)
   Lives inside index.html: built once, then opening it is instant. Left drawer (swipe right or tap the tune icon) with chat
   history, images, settings and your profile. Edit / retry, generated images kept on this device, dynamic suggestions, maths &
   chemistry rendering (veraai-render.js), confirmed NetChat actions executed in-page. Backend: Cloudflare Worker (cloudflare-vera/).
   ============================================================ */
(() => {
  "use strict";
  if (window.__veraLoaded) return; window.__veraLoaded = true;
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const R = () => window.VeraRender;
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const icon = (n) => `<span class="material-symbols-outlined" aria-hidden="true">${n}</span>`;
  const uid = () => window.netChatAuthUser?.uid || "guest";
  const K = { convs: () => `nx:vera:convs:${uid()}`, prefs: () => `nx:vera:settings:${uid()}` };
  const FEATURE_LABEL = { chat: "Everyday chat", reasoning: "Complex questions", research: "Deep research", document: "Files & images", code: "Code help", image: "Image creation", video: "Video", voice: "Voice typing" };
  const S = { open: false, layers: [], convs: [], cur: null, busy: false, att: null, usage: null, limits: null, staff: false, ctl: null, listening: false, voiceMode: false, lastSend: null, q: "", sugg: null, attCache: new Map(), imgCache: new Map(), afterClose: null };
  const read = (k, d) => { try { return JSON.parse(localStorage.getItem(k) || "null") ?? d; } catch { return d; } };
  const write = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } };
  const prefs = () => read(K.prefs(), {});
  const savePrefs = (p) => write(K.prefs(), { ...prefs(), ...p });
  const speakOn = () => prefs().speak === true;
  const lengthPref = () => ["short", "detailed"].includes(prefs().length) ? prefs().length : "balanced";
  const apiBase = () => { const u = String(window.NETCHAT_VERA_API_URL || "").trim().replace(/\/+$/, ""); return !u || /PASTE_YOUR|netlify/i.test(u) ? "" : u; };
  const toast = (m) => { try { (window.netChatToast || console.log)(m); } catch {} };
  const rid = () => Math.random().toString(36).slice(2) + Date.now().toString(36);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const pick = (a) => a[Math.floor(Math.random() * a.length)];
  const shuffle = (a) => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  const userData = () => window.netChatUserData || {};
  const firstName = () => String(userData().userFullname || window.netChatAuthUser?.displayName || "").trim().split(/\s+/)[0] || "";
  const token = async () => { const u = window.netChatAuthUser; if (!u?.getIdToken) throw Object.assign(new Error("Please sign in to NetChat first."), { code: "auth" }); return u.getIdToken(); };

  /* ---------------- generated images: kept on this device (IndexedDB) ---------------- */
  const idb = {
    db: null,
    async open() {
      if (this.db) return this.db;
      this.db = await new Promise((res, rej) => { const r = indexedDB.open("nx-vera", 1); r.onupgradeneeded = () => { const s = r.result.createObjectStore("images", { keyPath: "id" }); s.createIndex("uid", "uid"); }; r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
      return this.db;
    },
    async tx(mode, fn) { const db = await this.open(); return new Promise((res, rej) => { const t = db.transaction("images", mode), st = t.objectStore("images"); const out = fn(st); t.oncomplete = () => res(out?.result); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error); }); },
    put(rec) { return this.tx("readwrite", (s) => s.put(rec)); },
    get(id) { return this.tx("readonly", (s) => s.get(id)); },
    del(id) { return this.tx("readwrite", (s) => s.delete(id)); },
    all(u) { return this.tx("readonly", (s) => s.index("uid").getAll(u)).then((l) => (l || []).sort((a, b) => b.time - a.time)); },
    async clear(u) { for (const r of await this.all(u)) await this.del(r.id); }
  };
  async function saveImage(dataUrl, prompt, convId) {
    const rec = { id: rid(), uid: uid(), convId, prompt: String(prompt || "").slice(0, 300), dataUrl, time: Date.now() };
    S.imgCache.set(rec.id, dataUrl);
    try { await idb.put(rec); } catch { return { id: rec.id, kept: false }; }
    return { id: rec.id, kept: true };
  }
  async function imageUrl(id) { if (S.imgCache.has(id)) return S.imgCache.get(id); try { const r = await idb.get(id); if (r?.dataUrl) { S.imgCache.set(id, r.dataUrl); return r.dataUrl; } } catch {} return ""; }

  /* ---------------- conversations (stored on this device) ---------------- */
  function loadConvs() { S.convs = read(K.convs(), []); }
  function persist() {
    const slim = S.convs.slice(0, 60).map((c) => ({ ...c, messages: c.messages.slice(-120).map((m) => { const { image, ...r } = m; return r; }) }));
    if (!write(K.convs(), slim)) { slim.length = Math.min(slim.length, 20); write(K.convs(), slim); }
  }
  const titleFrom = (t) => String(t || "New chat").replace(/\s+/g, " ").trim().slice(0, 48) || "New chat";
  const conv = () => S.convs.find((c) => c.id === S.cur);
  function newConv() { const last = S.convs[0]; if (last && !last.messages.length) { S.cur = last.id; return last; } const c = { id: rid(), title: "New chat", updated: Date.now(), messages: [] }; S.convs.unshift(c); S.cur = c.id; return c; }

  /* ---------------- who is asking: sent with each message so Vera can answer "what's my NetChat name?" ---------------- */
  const PREF_KEYS = ["theme", "accent", "fontSize", "wallpaper", "chatBubble", "showTicks", "enterSend", "mediaVisibility", "previews", "msgNotif", "grpNotif", "vibrate", "autoDl", "dataMode"];
  function netChatContext() {
    const d = userData(), p = window.netChatPrefs, settings = {};
    if (p) for (const k of PREF_KEYS) { try { const v = p.get(k); if (["string", "number", "boolean"].includes(typeof v)) settings[k] = v; } catch {} }
    const pv = d.privacy || {}, privacy = {};
    for (const k of ["typing", "readReceipts", "lastSeen", "pfp", "grpInv"]) if (pv[k] !== undefined) privacy[k] = pv[k];
    return { name: d.userFullname || window.netChatAuthUser?.displayName || "", netChatId: d.netChatID || "", settings, privacy };
  }

  /* ---------------- dynamic suggestions: a different mix every time, some based on this person's own state ---------------- */
  const POOL = {
    learn: ["Explain how vaccines train the immune system", "Why is the sky blue and sunsets red?", "Explain photosynthesis in simple words", "How do black holes form?", "What caused the French Revolution?", "Explain supply and demand with a real example", "How does the internet actually work?", "Teach me the basics of probability", "What is the difference between DNA and RNA?", "Explain Newton's three laws with everyday examples", "How do batteries store energy?", "Explain how a bill becomes law"],
    chem: ["Balance this equation: Fe + O₂ → Fe₂O₃", "Explain oxidation and reduction with examples", "What happens when sodium reacts with water?", "How do I work out moles from grams?", "Explain Le Chatelier's principle simply", "What is the difference between ionic and covalent bonds?"],
    maths: ["Solve 2x² − 5x − 3 = 0 step by step", "Explain derivatives like I'm 12", "How do I find the area under a curve?", "Help me understand logarithms", "Simplify (x² − 9) / (x² + 5x + 6)", "Explain Pythagoras with a real-life example"],
    notes: [["Summarise a photo of my notes", "Summarise these notes in clear bullet points."], ["Make flashcards from my notes", "Make 10 flashcards from these notes."], ["Solve the question in my photo", "Read the question in this photo and solve it step by step."], ["Explain this diagram", "Explain this diagram to me step by step."], ["Check my homework photo", "Check my working in this photo and point out any mistakes."]],
    create: ["Create an image of a futuristic city at sunset", "Create an image of a cozy cabin in a snowy forest", "Create an image of a robot painting a portrait", "Create an image of a dragon made of clouds", "Create a logo of a fox for a coffee shop", "Create an image of an underwater library"],
    research: ["Research the latest news about renewable energy and cite sources", "Research how sleep affects learning, with sources", "Compare electric and hydrogen cars, with sources", "Research the history of the internet, with sources"],
    write: ["Help me write a polite email asking for an extension", "Write a short speech for my friend's birthday", "Improve this sentence: 'me and him goes to school'", "Write a cover letter opening for a first job", "Give me 5 ideas for a school project on climate"],
    code: ["Explain what a function is in Python with an example", "Show me how to reverse a string in JavaScript", "What is the difference between a list and a tuple?", "Help me understand recursion with a simple example"],
    fun: ["Tell me a fun fact I probably don't know", "Give me a riddle and wait for my answer", "Plan a 3-day study timetable for exams", "Teach me 5 useful phrases in French", "Quiz me with 5 general-knowledge questions"]
  };
  function suggestions() {
    const out = [], P = window.netChatPrefs, d = userData(), pv = d.privacy || {};
    const last = S.convs.find((c) => c.messages.length && c.title !== "New chat");
    if (last && Math.random() < 0.7) out.push({ i: "history", t: `Continue: ${last.title.slice(0, 40)}`, kind: "open", id: last.id });
    const themes = { midnight: "Midnight Neon", abyss: "Abyss", aurora: "Aurora", ocean: "Ocean", ember: "Ember" }, curTheme = P?.get("theme") || "midnight";
    const net = [
      ["badge", "What's my NetChat name and ID?"],
      ["palette", `Change my theme to ${themes[pick(Object.keys(themes).filter((k) => k !== curTheme))]}`],
      [pv.typing === false ? "keyboard" : "keyboard_off", pv.typing === false ? "Turn my typing indicator back on" : "Turn off my typing indicator"],
      ["text_fields", `Set my font size to ${pick(["Small", "Large", "Extra Large"])}`],
      ["lock", "Who can see my last seen? Show me my privacy settings"],
      ["block", "Who have I blocked on NetChat?"],
      ["notifications_off", "Turn off group message sounds"],
      ["group_add", "Help me start a new group"]
    ];
    const n = pick(net); out.push({ i: n[0], t: n[1], kind: "send" });
    const cats = shuffle(["learn", "chem", "maths", "notes", "create", "research", "write", "code", "fun"]);
    for (const c of cats) {
      if (out.length >= 6) break;
      if (c === "notes") { const n2 = pick(POOL.notes); out.push({ i: "photo_camera", t: n2[0], kind: "attach", prompt: n2[1] }); continue; }
      const ico = { learn: "school", chem: "science", maths: "calculate", create: "image", research: "travel_explore", write: "edit_note", code: "code", fun: "emoji_objects" }[c];
      out.push({ i: ico, t: pick(POOL[c]), kind: "send" });
    }
    return shuffle(out).slice(0, 6);
  }

  /* ---------------- layers: the phone's Back button closes the top-most layer (dialog > panel > drawer > Vera) ---------------- */
  function pushLayer(name) { S.layers.push(name); try { history.pushState({ vera: S.layers.length }, ""); } catch {} }
  function back() { if (S.layers.length) { try { history.back(); return; } catch {} } hideLayer(S.layers.pop()); }
  function hideLayer(name) {
    if (!name) return;
    if (name === "chat") return finishClose();
    if (name === "side") { $("#veraModal").classList.remove("side-open"); $("#veraSide")?.setAttribute("aria-hidden", "true"); return; }
    const p = $(`[data-panel="${name}"]`); if (p) { p.classList.remove("open"); p.setAttribute("aria-hidden", "true"); }
  }
  window.addEventListener("popstate", () => {
    if (!S.open) return;
    const d = history.state && typeof history.state.vera === "number" ? history.state.vera : 0;
    while (S.layers.length > d) hideLayer(S.layers.pop());
  });
  function closeAll(cb) {
    if (!S.open) return cb && cb();
    S.afterClose = cb || null;
    if (S.layers.length) { try { history.go(-S.layers.length); setTimeout(() => { if (S.open) { S.layers.length = 0; finishClose(); } }, 600); return; } catch {} }
    S.layers.length = 0; finishClose();
  }

  /* ---------------- dialogs (no browser confirm/prompt) ---------------- */
  function ask({ title, body = "", input, ok = "OK", danger = false, cancel = "Cancel" }) {
    return new Promise((resolve) => {
      const d = document.createElement("div"); d.className = "v-dialog-bg";
      d.innerHTML = `<div class="v-dialog" role="dialog" aria-modal="true"><h3>${esc(title)}</h3>${body ? `<p>${esc(body)}</p>` : ""}${input !== undefined ? `<input type="text" maxlength="60" value="${esc(input)}" aria-label="${esc(title)}">` : ""}<div class="v-dialog-acts">${cancel ? `<button type="button" data-no>${esc(cancel)}</button>` : ""}<button type="button" data-yes class="${danger ? "danger" : "primary"}">${esc(ok)}</button></div></div>`;
      $("#veraModal").appendChild(d); const inp = $("input", d); (inp || $("[data-yes]", d)).focus(); inp?.select();
      const end = (v) => { d.remove(); resolve(v); };
      d.addEventListener("click", (e) => { if (e.target === d || e.target.closest("[data-no]")) end(null); else if (e.target.closest("[data-yes]")) end(inp ? inp.value.trim() || null : true); });
      inp?.addEventListener("keydown", (e) => { if (e.key === "Enter") end(inp.value.trim() || null); if (e.key === "Escape") end(null); });
    });
  }

  /* ---------------- shell ---------------- */
  function shell() {
    if ($("#veraModal")) return;
    const m = document.createElement("div"); m.id = "veraModal"; m.className = "v-root"; m.setAttribute("aria-hidden", "true");
    m.innerHTML = `
    <section class="v-shell" role="dialog" aria-modal="true" aria-labelledby="veraTitle">
      <header class="v-head">
        <button class="v-ib v-menu" id="veraMenu" aria-label="Open menu: chats, images, settings" title="Menu">${icon("tune")}</button>
        <div class="v-brand"><span class="v-logo"><img src="vera-logo.png" alt=""></span><span class="v-brand-t"><b id="veraTitle">Vera AI</b><small id="veraSub">Your NetChat assistant</small></span></div>
        <button class="v-ib" id="veraNew" aria-label="New chat" title="New chat">${icon("edit_square")}</button>
        <button class="v-ib" id="veraClose" aria-label="Close Vera" title="Close">${icon("close")}</button>
      </header>
      <div class="v-banner" id="veraBanner" hidden></div>
      <main class="v-body" id="veraBody" aria-live="polite"><div class="v-thread" id="veraThread"></div></main>
      <button class="v-jump" id="veraJump" hidden aria-label="Jump to latest">${icon("keyboard_arrow_down")}</button>
      <footer class="v-composer">
        <div class="v-att" id="veraAtt" hidden></div>
        <div class="v-bar">
          <button class="v-ib" id="veraAttach" aria-label="Attach a file or photo" title="Attach">${icon("add_circle")}</button>
          <textarea id="veraInput" rows="1" placeholder="Ask Vera anything…" aria-label="Message Vera" enterkeyhint="send"></textarea>
          <button class="v-ib" id="veraMic" aria-label="Voice input" title="Voice">${icon("mic")}</button>
          <button class="v-send" id="veraSend" aria-label="Send">${icon("arrow_upward")}</button>
        </div>
        <input id="veraFile" type="file" hidden accept="image/*,.pdf,.txt,.md,.csv,.docx,.xlsx,.pptx">
        <div class="v-foot">Vera can make mistakes. Outside AI services may process your requests.</div>
      </footer>
    </section>
    <div class="v-scrim" id="veraScrim"></div>
    <aside class="v-side" id="veraSide" aria-hidden="true" aria-label="Vera menu">
      <div class="v-side-top">
        <div class="v-side-brand"><span class="v-logo"><img src="vera-logo.png" alt=""></span><b>Vera AI</b><button class="v-ib v-side-x" id="veraSideX" aria-label="Close menu">${icon("close")}</button></div>
        <button class="v-newchat" id="veraNew2" type="button">${icon("add")}<span>New chat</span></button>
        <label class="v-search">${icon("search")}<input id="veraSearch" type="search" placeholder="Search chats" aria-label="Search chats" autocomplete="off"></label>
      </div>
      <nav class="v-hist" id="veraHist" aria-label="Chat history"></nav>
      <div class="v-side-nav">
        <button type="button" class="v-navrow" id="navImages">${icon("photo_library")}<span>My images</span><em id="navImgCount"></em></button>
        <button type="button" class="v-navrow" id="navSettings">${icon("settings")}<span>Settings</span></button>
      </div>
      <button type="button" class="v-profile" id="veraProfile" aria-label="Your profile and Vera settings"></button>
    </aside>
    <section class="v-panel" data-panel="settings" aria-hidden="true"></section>
    <section class="v-panel" data-panel="images" aria-hidden="true"></section>
    <section class="v-panel v-viewer" data-panel="viewer" aria-hidden="true"></section>`;
    document.body.appendChild(m);
    $("#veraClose").onclick = () => closeAll();
    $("#veraMenu").onclick = openSide; $("#veraSideX").onclick = () => back(); $("#veraScrim").onclick = () => back();
    $("#veraNew").onclick = $("#veraNew2").onclick = () => { if (S.busy) return toast("Please wait for Vera to finish."); if (S.layers.includes("side")) back(); newConv(); renderAll(); persist(); $("#veraInput").focus(); };
    $("#navSettings").onclick = () => openSettings(); $("#veraProfile").onclick = () => openSettings(); $("#navImages").onclick = openImages;
    $("#veraSend").onclick = () => (S.busy ? stop() : submit());
    $("#veraAttach").onclick = () => $("#veraFile").click();
    $("#veraFile").onchange = (e) => { pickFile(e.target.files?.[0]); e.target.value = ""; };
    $("#veraMic").onclick = toggleMic;
    $("#veraSearch").oninput = (e) => { S.q = e.target.value.trim().toLowerCase(); renderHistory(); };
    const ta = $("#veraInput");
    ta.addEventListener("input", () => { ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight, 150) + "px"; syncSend(); });
    ta.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing && matchMedia("(hover:hover)").matches) { e.preventDefault(); submit(); } });
    ta.addEventListener("paste", (e) => { const f = [...(e.clipboardData?.files || [])].find((x) => x.type.startsWith("image/")); if (f) { e.preventDefault(); pickFile(f); } });
    const body = $("#veraBody");
    body.addEventListener("scroll", () => { $("#veraJump").hidden = body.scrollHeight - body.scrollTop - body.clientHeight < 240; });
    $("#veraJump").onclick = () => scrollEnd(true);
    body.addEventListener("click", onBodyClick);
    $("#veraHist").addEventListener("click", onHistClick);
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && S.open) { const d = $(".v-dialog-bg"); if (d) return d.remove(); back(); } });
    window.addEventListener("online", banner); window.addEventListener("offline", banner);
    gestures(m);
  }
  function banner() {
    const b = $("#veraBanner"); if (!b) return;
    const msg = !navigator.onLine ? "You're offline. Vera needs an internet connection." : !apiBase() ? "Vera's server isn't connected yet. The app owner needs to finish the Cloudflare setup (see cloudflare-vera/README)." : "";
    b.hidden = !msg; b.textContent = msg;
  }
  const syncSend = () => { const s = $("#veraSend"); if (!s) return; const has = $("#veraInput").value.trim() || S.att; s.classList.toggle("stop", S.busy); s.innerHTML = icon(S.busy ? "stop" : "arrow_upward"); s.disabled = !S.busy && !has; s.setAttribute("aria-label", S.busy ? "Stop" : "Send"); };

  /* ---------------- drawer: tap the tune icon or swipe right (drag follows your finger) ---------------- */
  function openSide() { if (S.layers.includes("side")) return; renderHistory(); renderProfile(); $("#veraModal").classList.add("side-open"); $("#veraSide").setAttribute("aria-hidden", "false"); pushLayer("side"); }
  function gestures(m) {
    const side = $("#veraSide"), scrim = $("#veraScrim"); let g = null;
    const W = () => side.offsetWidth || 300;
    m.addEventListener("touchstart", (e) => {
      if (e.touches.length !== 1 || matchMedia("(min-width:1000px)").matches) return;
      const t = e.touches[0], open = S.layers.includes("side");
      if (!open && S.layers[S.layers.length - 1] !== "chat") return;                     // a panel is on top
      if (!open && e.target.closest(".vr-code, .vr-table, .vm-block, textarea, input, .v-dialog-bg")) return;
      g = { x: t.clientX, y: t.clientY, open, drag: false, dx: 0 };
    }, { passive: true });
    m.addEventListener("touchmove", (e) => {
      if (!g) return; const t = e.touches[0], dx = t.clientX - g.x, dy = t.clientY - g.y;
      if (!g.drag) { if (Math.abs(dy) > 14 && Math.abs(dy) > Math.abs(dx)) { g = null; return; } if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.4 && ((!g.open && dx > 0) || (g.open && dx < 0))) { g.drag = true; side.style.transition = scrim.style.transition = "none"; } else return; }
      g.dx = dx; const w = W(), shown = Math.max(0, Math.min(w, (g.open ? w : 0) + dx));
      side.style.transform = `translateX(${shown - w}px)`; scrim.style.opacity = String(shown / w); scrim.style.pointerEvents = "auto"; scrim.style.visibility = "visible";
    }, { passive: true });
    const end = () => {
      if (!g) return; const d = g; g = null; side.style.transition = scrim.style.transition = ""; side.style.transform = scrim.style.opacity = scrim.style.pointerEvents = scrim.style.visibility = "";
      if (!d.drag) return; const w = W(), shown = (d.open ? w : 0) + d.dx;
      if (!d.open && shown > w * 0.35) openSide(); else if (d.open && shown < w * 0.65) back();
    };
    m.addEventListener("touchend", end, { passive: true }); m.addEventListener("touchcancel", end, { passive: true });
  }

  /* ---------------- open / close ---------------- */
  async function open(opts) {
    if (S.open) return;
    shell(); loadConvs();
    if (!window.netChatAuthUser) { await Promise.race([window.netChatUserReady, sleep(4000)]).catch(() => {}); loadConvs(); }
    const last = S.convs[0];
    if (opts?.fresh) newConv(); else if (last && Date.now() - last.updated < 3600e3) S.cur = last.id; else newConv();
    S.open = true; S.layers = []; S.sugg = null;
    const m = $("#veraModal"); m.classList.add("open"); m.setAttribute("aria-hidden", "false"); document.body.classList.add("vera-open");
    pushLayer("chat"); banner(); renderAll(); refreshMe(); renderProfile();
    if (opts?.prompt) { $("#veraInput").value = opts.prompt; $("#veraInput").dispatchEvent(new Event("input")); }
  }
  function finishClose() {
    const m = $("#veraModal"); if (!m) return;
    stop(); stopSpeak(); stopMic(true); $$(".v-panel.open").forEach((p) => { p.classList.remove("open"); p.setAttribute("aria-hidden", "true"); });
    m.classList.remove("open", "side-open"); m.setAttribute("aria-hidden", "true"); document.body.classList.remove("vera-open"); S.open = false; S.layers = []; persist();
    const cb = S.afterClose; S.afterClose = null; if (cb) setTimeout(cb, 60);
  }
  window.netChatOpenVera = (o) => open(o || {});
  window.netChatCloseVera = () => closeAll();

  /* ---------------- sidebar: history + profile ---------------- */
  const ago = (t) => { const s = (Date.now() - t) / 1000; return s < 60 ? "Just now" : s < 3600 ? Math.floor(s / 60) + " min" : s < 86400 ? Math.floor(s / 3600) + " h" : new Date(t).toLocaleDateString([], { day: "numeric", month: "short" }); };
  function renderHistory() {
    const box = $("#veraHist"); if (!box) return;
    const list = S.convs.filter((c) => c.messages.length && (!S.q || c.title.toLowerCase().includes(S.q) || c.messages.some((m) => (m.text || "").toLowerCase().includes(S.q)))).sort((a, b) => b.updated - a.updated);
    if (!list.length) { box.innerHTML = `<p class="v-empty">${S.q ? "No chats match your search." : "Your chats will appear here."}</p>`; return; }
    const day = 86400e3, start = new Date().setHours(0, 0, 0, 0), groups = [["Today", start], ["Yesterday", start - day], ["Previous 7 days", start - 7 * day], ["Earlier", -Infinity]], used = new Set();
    box.innerHTML = groups.map(([label, from]) => {
      const items = list.filter((c) => !used.has(c.id) && c.updated >= from); items.forEach((c) => used.add(c.id));
      return items.length ? `<div class="v-grp">${label}</div>${items.map((c) => `<div class="v-conv${c.id === S.cur ? " cur" : ""}" data-id="${c.id}"><button type="button" class="v-conv-open" data-open><b>${esc(c.title)}</b><small>${ago(c.updated)}</small></button><button type="button" class="v-ib v-conv-more" data-more aria-label="Chat options">${icon("more_horiz")}</button></div>`).join("")}` : "";
    }).join("");
    imageCount();
  }
  async function imageCount() { try { const n = (await idb.all(uid())).length; const e = $("#navImgCount"); if (e) e.textContent = n ? String(n) : ""; } catch {} }
  function renderProfile() {
    const el = $("#veraProfile"); if (!el) return; const d = userData(), u = window.netChatAuthUser;
    const photo = d.profileImage || u?.photoURL || "default-avatar.png";
    el.innerHTML = `<img src="${esc(photo)}" alt="" onerror="this.src='default-avatar.png'"><span><b>${esc(d.userFullname || u?.displayName || "NetChat user")}</b><small>${esc(d.netChatID ? "NetChat ID · " + d.netChatID : u?.email || "")}</small></span>${icon("chevron_right")}`;
  }
  async function onHistClick(e) {
    const row = e.target.closest(".v-conv"); if (!row) return; const id = row.dataset.id, c = S.convs.find((x) => x.id === id); if (!c) return;
    if (e.target.closest("[data-open]")) { if (S.busy) return toast("Please wait for Vera to finish."); S.cur = id; back(); renderAll(); return; }
    if (e.target.closest("[data-more]")) {
      $$(".v-menu-pop").forEach((x) => x.remove());
      const pop = document.createElement("div"); pop.className = "v-menu-pop"; pop.innerHTML = `<button data-r>${icon("edit")}Rename</button><button data-d class="danger">${icon("delete")}Delete</button>`; row.appendChild(pop);
      const off = (ev) => { if (!pop.contains(ev.target)) { pop.remove(); document.removeEventListener("click", off, true); } }; setTimeout(() => document.addEventListener("click", off, true), 0);
      $("[data-r]", pop).onclick = async () => { pop.remove(); const v = await ask({ title: "Rename chat", input: c.title, ok: "Save" }); if (v) { c.title = titleFrom(v); persist(); renderHistory(); if (id === S.cur) $("#veraSub").textContent = c.title; } };
      $("[data-d]", pop).onclick = async () => { pop.remove(); if (!(await ask({ title: "Delete this chat?", body: "It will be removed from this device.", ok: "Delete", danger: true }))) return; S.convs = S.convs.filter((x) => x.id !== id); if (S.cur === id) { S.cur = null; newConv(); renderAll(); } persist(); renderHistory(); };
    }
  }

  /* ---------------- conversation view ---------------- */
  const greeting = () => { const h = new Date().getHours(); return h < 5 ? "Still up" : h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening"; };
  function renderAll() {
    const th = $("#veraThread"); th.innerHTML = ""; const c = conv();
    if (!c || !c.messages.length) welcome(th);
    else c.messages.forEach((m, i) => th.appendChild(msgEl(m, i === c.messages.length - 1)));
    $("#veraSub").textContent = c?.messages.length ? titleFrom(c.title) : "Your NetChat assistant";
    syncSend(); renderAtt(); if (c?.messages.length) scrollEnd(); else $("#veraBody").scrollTop = 0;
  }
  function welcome(th) {
    S.sugg = S.sugg || suggestions(); const n = firstName();
    th.innerHTML = `<div class="v-welcome"><div class="v-big-logo"><img src="vera-logo.png" alt=""></div><h2>${greeting()}${n ? ", " + esc(n) : ""}</h2><p>How can I help you today?</p></div><div class="v-ideas">${S.sugg.map((s, i) => `<button type="button" class="v-idea" data-i="${i}">${icon(s.i)}<span>${esc(s.t)}</span></button>`).join("")}</div><button type="button" class="v-shuffle" id="veraShuffle">${icon("shuffle")}More ideas</button>`;
    $$(".v-idea", th).forEach((b) => b.onclick = () => useIdea(S.sugg[+b.dataset.i]));
    $("#veraShuffle", th).onclick = () => { S.sugg = suggestions(); renderAll(); };
  }
  function useIdea(s) {
    if (!s) return;
    if (s.kind === "open") { S.cur = s.id; return renderAll(); }
    const ta = $("#veraInput"); ta.value = s.kind === "attach" ? s.prompt : s.t; ta.dispatchEvent(new Event("input"));
    if (s.kind === "attach") { toast("Choose the photo or file"); $("#veraFile").click(); } else submit();
  }
  function attHtml(m) {
    let h = "";
    if (m.thumb) h += `<img class="v-thumb" src="${esc(m.thumb)}" alt="Attached photo">`;
    if (m.att && !m.thumb) h += `<div class="v-attchip">${icon("description")}<span>${esc(m.att.name)}</span></div>`;
    return h;
  }
  function msgEl(m, isLast) {
    const w = document.createElement("div"); w.className = `v-msg ${m.role}`; w.dataset.id = m.id;
    if (m.role === "system") { w.innerHTML = `<div class="v-sys">${esc(m.text)}</div>`; return w; }
    if (m.role === "user") {
      w.innerHTML = `<div class="v-ubox">${attHtml(m)}<div class="v-bubble">${esc(m.text).replace(/\n/g, "<br>")}</div><div class="v-uacts"><button type="button" data-act="edit" aria-label="Edit message" title="Edit">${icon("edit")}</button><button type="button" data-act="copy" aria-label="Copy" title="Copy">${icon("content_copy")}</button></div></div>`;
      return w;
    }
    let h = `<div class="v-av"><img src="vera-logo.png" alt=""></div><div class="v-abox">`;
    if (m.text) h += `<div class="v-ans${m.error ? " err" : ""}">${R().md(m.text, { sources: m.sources })}</div>`;
    if (m.imageId || m.image) h += `<figure class="v-gen" data-img="${esc(m.imageId || "")}"><img alt="Image created by Vera" ${m.image ? `src="${esc(m.image)}"` : ""}><figcaption><button type="button" data-imgact="save">${icon("download")}Save</button><button type="button" data-imgact="share">${icon("share")}Share</button><button type="button" data-imgact="gallery">${icon("photo_library")}My images</button></figcaption></figure>`;
    else if (m.hadImage) h += `<div class="v-gen-gone">${icon("image")}Image not kept on this device</div>`;
    if (m.sources?.length) h += `<div class="v-sources"><b>Sources</b>${m.sources.map((s) => `<a href="${esc(s.url)}" target="_blank" rel="noopener noreferrer" id="src-${m.id}-${s.n}">${s.n}. ${esc(s.title || s.url)}</a>`).join("")}</div>`;
    if (m.notes?.length) h += `<div class="v-note">${icon("info")}${esc(m.notes.join(" "))}</div>`;
    const acts = m.actions?.length ? m.actions : m.action ? [m.action] : [];
    if (acts.length && !m.actionDone) h += actionCard(m, acts);
    h += `<div class="v-acts"><button type="button" data-act="copy" aria-label="Copy" title="Copy">${icon("content_copy")}</button><button type="button" data-act="speak" aria-label="Read aloud" title="Read aloud">${icon("volume_up")}</button>`;
    if (!m.error) h += `<button type="button" data-act="up" aria-label="Good answer" title="Good answer"${m.fb === "up" ? ' class="fb-on"' : ""}${m.fb ? " disabled" : ""}>${icon("thumb_up")}</button><button type="button" data-act="down" aria-label="Bad answer" title="Bad answer"${m.fb === "down" ? ' class="fb-on"' : ""}${m.fb ? " disabled" : ""}>${icon("thumb_down")}</button>`;
    h += `<button type="button" data-act="retry" class="${m.error ? "retry hot" : "retry"}" aria-label="Try again" title="Try again">${icon("refresh")}${m.error ? "Try again" : ""}</button></div></div>`;
    w.innerHTML = h;
    const fig = $("figure.v-gen", w); if (fig && !m.image && m.imageId) imageUrl(m.imageId).then((u) => { const im = $("img", fig); if (u) im.src = u; else fig.replaceWith(Object.assign(document.createElement("div"), { className: "v-gen-gone", innerHTML: `${icon("image")}This image was removed` })); });
    return w;
  }
  function scrollEnd(smooth) { const b = $("#veraBody"); if (b) b.scrollTo({ top: b.scrollHeight, behavior: smooth ? "smooth" : "auto" }); }
  function addMsg(m) {
    const c = conv() || newConv(); m = { id: rid(), time: Date.now(), ...m }; c.messages.push(m); c.updated = Date.now();
    if (c.title === "New chat" && m.role === "user" && m.text) c.title = titleFrom(m.text);
    S.convs.sort((a, b) => b.updated - a.updated);
    if ($(".v-welcome", $("#veraThread"))) renderAll(); else $("#veraThread").appendChild(msgEl(m, true));
    $("#veraSub").textContent = titleFrom(c.title); scrollEnd(true); persist(); return m;
  }
  function replaceMsgEl(m) { const old = $(`[data-id="${m.id}"]`), n = msgEl(m, false); old ? old.replaceWith(n) : $("#veraThread").appendChild(n); }
  function status(text) {
    $("#veraBusy")?.remove(); clearTimeout(status.t1); clearTimeout(status.t2); if (!text) return;
    const d = document.createElement("div"); d.id = "veraBusy"; d.className = "v-status"; d.innerHTML = `<div class="v-av"><img src="vera-logo.png" alt=""></div><div class="v-typing"><span class="v-dots"><i></i><i></i><i></i></span><span id="veraBusyT">${esc(text)}</span></div>`;
    $("#veraThread").appendChild(d); scrollEnd(true);
    status.t1 = setTimeout(() => { const t = $("#veraBusyT"); if (t) t.textContent = "Still working on it…"; }, 8000);
    status.t2 = setTimeout(() => { const t = $("#veraBusyT"); if (t) t.textContent = "Taking longer than usual — Vera is trying another route…"; }, 20000);
  }

  /* ---------------- clicks inside the conversation ---------------- */
  async function onBodyClick(e) {
    const t = e.target;
    const cite = t.closest("[data-cite]"); if (cite) { e.preventDefault(); const mid = cite.closest(".v-msg")?.dataset.id; $(`#src-${mid}-${cite.dataset.cite}`)?.scrollIntoView({ block: "center", behavior: "smooth" }); return; }
    if (t.closest("[data-copy]")) { const code = t.closest(".vr-code").querySelector("code").textContent; try { await navigator.clipboard.writeText(code); toast("Copied"); } catch { toast("Couldn't copy"); } return; }
    if (t.closest("[data-run]")) return runPython(t.closest(".vr-code"));
    const ia = t.closest("[data-imgact]"); if (ia) return imageAction(ia.dataset.imgact, ia.closest("figure"));
    const msgNode = t.closest(".v-msg"), m = conv()?.messages.find((x) => x.id === msgNode?.dataset.id);
    const act = t.closest("[data-act]");
    if (act && m) {
      const a = act.dataset.act;
      if (a === "copy") { try { await navigator.clipboard.writeText(m.text); toast("Copied"); } catch { toast("Couldn't copy"); } }
      else if (a === "speak") speak(m.text, true);
      else if (a === "retry") regenerate();
      else if (a === "edit") startEdit(m, msgNode);
      else if (a === "up" || a === "down") vote(a, m, act);
      return;
    }
    const card = t.closest(".v-action");
    if (card) {
      const am = conv()?.messages.find((x) => x.id === card.dataset.mid); if (!am) return;
      if (t.closest("[data-no]")) { am.actionDone = true; persist(); card.remove(); addMsg({ role: "system", text: "Cancelled. Nothing was changed." }); }
      else if (t.closest("[data-do]")) { t.closest("[data-do]").disabled = true; await executeActions(am); }
    }
  }

  /* ---------------- edit a sent message / try again ---------------- */
  function startEdit(m, node) {
    if (S.busy) return toast("Please wait for Vera to finish.");
    const box = $(".v-ubox", node); box.innerHTML = `${attHtml(m)}<textarea class="v-edit" rows="3" aria-label="Edit your message"></textarea><div class="v-edit-acts"><button type="button" data-ecancel>Cancel</button><button type="button" data-esend class="primary">${icon("arrow_upward")}Send</button></div>`;
    const ta = $("textarea", box); ta.value = m.text; ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
    ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight, 220) + "px"; ta.addEventListener("input", () => { ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight, 220) + "px"; });
    $("[data-ecancel]", box).onclick = () => node.replaceWith(msgEl(m));
    $("[data-esend]", box).onclick = () => { const v = ta.value.trim(); if (!v) return; resendFrom(m, v); };
  }
  function resendFrom(m, text) {
    const c = conv(), i = c.messages.findIndex((x) => x.id === m.id); if (i < 0) return;
    const att = S.attCache.get(m.id) || null; const hadFile = (m.att || m.thumb) && !att;
    c.messages = c.messages.slice(0, i); c.updated = Date.now();
    const nm = { ...m, id: rid(), text, time: Date.now(), att: att ? m.att : null, thumb: att ? m.thumb : undefined };
    if (att) S.attCache.set(nm.id, att); delete nm.hadFile;
    c.messages.push(nm); persist(); renderAll();
    if (hadFile) addMsg({ role: "system", text: "The original file isn't kept after a restart, so I'm sending only your edited text." });
    send(text, att);
  }
  function regenerate() {
    if (S.busy) return;
    const c = conv(); if (!c) return; let i = c.messages.length - 1; while (i >= 0 && c.messages[i].role !== "user") i--;
    if (i < 0) return; const u = c.messages[i]; c.messages = c.messages.slice(0, i + 1); persist(); renderAll();
    const att = S.attCache.get(u.id) || null; if ((u.att || u.thumb) && !att) addMsg({ role: "system", text: "The original file isn't kept after a restart, so I'm answering from your text only." });
    send(u.text, att);
  }

  /* ---------------- NetChat actions: confirm card, then executed in this page with the user's own permissions ---------------- */
  const PREF_LABEL = { theme: "Theme", accent: "Accent colour", fontSize: "Font size", wallpaper: "Chat wallpaper", chatBubble: "Bubble style", showTicks: "Message ticks", enterSend: "Enter key sends", mediaVisibility: "Show media in gallery", previews: "Chat-list previews", msgNotif: "Message notifications", grpNotif: "Group message sounds", vibrate: "Vibration", autoDl: "Media auto-download", dataMode: "Data mode" };
  const THEME_NAME = { midnight: "Midnight Neon", abyss: "Abyss", aurora: "Aurora", ocean: "Ocean", ember: "Ember" };
  const PRIV_LABEL = { typing: "Typing indicator", readReceipts: "Read receipts", lastSeen: "Last seen", pfp: "Profile photo", grpInv: "Group invitations" };
  const onOff = (v) => (v ? "on" : "off");
  function describe(a) {
    const g = a.args;
    switch (a.type) {
      case "set_pref": {
        if (g.key === "sounds") return `Turn the “${g.sound}” sound ${onOff(g.value)}`;
        const L = PREF_LABEL[g.key] || g.key; return typeof g.value === "boolean" ? `Turn ${L} ${onOff(g.value)}` : `Set ${L} to “${g.key === "theme" ? THEME_NAME[g.value] : g.value || "Default"}”`; }
      case "set_privacy": return typeof g.value === "boolean" ? `Turn ${PRIV_LABEL[g.key]} ${onOff(g.value)}` : `Set ${PRIV_LABEL[g.key]} to “${g.value}”`;
      case "set_profile": return "Update your profile: " + [g.name && `name “${g.name}”`, g.about !== undefined && "About", g.signature !== undefined && "Signature"].filter(Boolean).join(", ");
      case "create_group": return `Start a new group${g.name ? ` “${g.name}”` : ""}`;
      case "list_blocked": return "Show the people you've blocked";
      case "unblock": return `Unblock “${g.name}”`;
      case "open_settings": return g.page ? `Open ${g.page[0].toUpperCase() + g.page.slice(1)} settings` : "Open NetChat settings";
      default: return `Open ${({ new_group: "New group", add_contact: "Add contact", linked_devices: "Linked devices", my_qr: "My QR code", scan_qr: "Scan a QR code", sound_settings: "Sound settings" })[g.screen] || String(g.screen || "").replace(/_/g, " ")}`;
    }
  }
  function actionCard(m, acts) {
    const need = acts.some((a) => a.needsConfirm);
    return `<div class="v-action" data-mid="${m.id}"><div class="v-action-t">${icon(need ? "verified_user" : "open_in_new")}<div>${acts.map((a) => `<span>${esc(describe(a))}</span>`).join("")}</div></div><div class="v-action-b"><button type="button" class="ok" data-do>${need ? (acts.length > 1 ? "Confirm all" : "Confirm") : "Open"}</button>${need ? `<button type="button" data-no>Cancel</button>` : ""}</div></div>`;
  }
  const FS = () => import("https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js");
  const userRef = () => window.netChatUserRef || (window.netChatDoc && window.netChatDB && window.netChatDoc(window.netChatDB, "user", uid()));
  async function runOne(a) {
    const g = a.args;
    if (a.type === "set_pref") {
      const P = window.netChatPrefs; if (!P) throw new Error("NetChat isn't ready yet.");
      let v = g.value, key = g.key;
      if (key === "sounds") { v = { sent: true, received: true, typing: false, call: true, ...(P.get("sounds", {}) || {}) }; v[g.sound] = g.value; }
      const synced = await P.set(key, v); return synced ? "" : " (saved on this device)";
    }
    if (a.type === "set_privacy") {
      const ref = userRef(); if (!ref || !window.netChatUpdateDoc) throw new Error("NetChat isn't ready yet.");
      await window.netChatUpdateDoc(ref, { [`privacy.${g.key}`]: g.value });
      const d = userData(); window.netChatUserData = { ...d, privacy: { ...(d.privacy || {}), [g.key]: g.value } };
      if (g.key === "typing" && g.value === false) window.netChatStopTyping?.();
      const inp = $(`.set-row[data-key="${g.key}"] input[type="checkbox"]`); if (inp && typeof g.value === "boolean") inp.checked = g.value;
      return "";
    }
    if (a.type === "set_profile") {
      const ref = userRef(); if (!ref || !window.netChatUpdateDoc) throw new Error("NetChat isn't ready yet.");
      const patch = {}; if (g.name) patch.userFullname = g.name; if (g.about !== undefined) patch.about = g.about; if (g.signature !== undefined) patch.signature = g.signature;
      await window.netChatUpdateDoc(ref, patch); window.netChatUserData = { ...userData(), ...patch };
      if (g.name) { const pn = $("#profileName"); if (pn) pn.textContent = g.name; }
      window.netChatSenderProfileCacheClear?.(); renderProfile(); return "";
    }
    if (a.type === "list_blocked" || a.type === "unblock") {
      const f = await FS(), snap = await f.getDocs(f.collection(window.netChatDB, "user", uid(), "blockedUsers")), items = snap.docs.map((d) => ({ id: d.id, name: d.data().userFullname || "NetChat User" }));
      if (a.type === "list_blocked") return items.length ? `You've blocked: ${items.map((x) => x.name).join(", ")}.` : "You haven't blocked anyone.";
      const q = g.name.toLowerCase(); const hit = items.filter((x) => x.name.toLowerCase() === q); const hits = hit.length ? hit : items.filter((x) => x.name.toLowerCase().includes(q));
      if (hits.length !== 1) throw new Error(hits.length ? `More than one blocked person matches “${g.name}”: ${hits.map((x) => x.name).join(", ")}.` : `I couldn't find “${g.name}” in your blocked list.`);
      await f.deleteDoc(f.doc(window.netChatDB, "user", uid(), "blockedUsers", hits[0].id)); return "";
    }
    if (a.type === "create_group") { await navigateNetChat({ type: "screen", screen: "new_group", name: g.name }); return "NAV"; }
    if (a.type === "open_settings") { await navigateNetChat({ type: "settings", page: g.page }); return "NAV"; }
    if (a.type === "open_screen") { await navigateNetChat({ type: "screen", screen: g.screen }); return "NAV"; }
    throw new Error("That isn't something I can do.");
  }
  /* Opens a NetChat settings page / screen with the same buttons and functions people tap themselves. Vera closes first. */
  const $q = (sel) => document.querySelector(sel);
  const waitFor = (test, ms = 6000) => new Promise((resolve) => { const t0 = Date.now(); const tick = () => { let v = null; try { v = test(); } catch {} if (v) return resolve(v); if (Date.now() - t0 > ms) return resolve(null); setTimeout(tick, 100); }; tick(); });
  const MENU_BTN = { new_group: '[data-act="newGroup"]', broadcast: '[data-act="broadcast"]', achievements: '[data-act="achievements"]', linked_devices: '[data-act="linkedDevices"]', add_contact: "#btnAddContact", communities: "#communitiesNavBtn" };
  const FN_SCREEN = { channels: "netChatOpenChannels", my_qr: "netChatOpenMyQR", scan_qr: "netChatOpenScanQR", sound_settings: "netChatOpenSoundSettings", verification: "netChatOpenVerification" };
  async function goNetChat(intent) {
    try { await Promise.race([window.netChatUserReady, sleep(3000)]); } catch {}
    if (intent.type === "settings") {
      if (!(await waitFor(() => window.netChatOpenSettings))) return "Settings isn't ready yet.";
      window.netChatOpenSettings(); const page = String(intent.page || "").replace(/["\\]/g, "");
      if (page) { const b = await waitFor(() => $q(`#settingsPage [data-sub="${page}"]`), 1500); b?.click(); }
      return "";
    }
    const sc = intent.screen;
    if (sc === "starred" || sc === "scheduled") { const f = await waitFor(() => window.netChatOpenFeature); if (!f) return "That screen isn't ready yet."; f(sc); return ""; }
    if (FN_SCREEN[sc]) { const f = await waitFor(() => window[FN_SCREEN[sc]]); if (!f) return "That screen isn't ready yet."; f(); return ""; }
    const el = MENU_BTN[sc] && (await waitFor(() => $q(MENU_BTN[sc])));
    if (!el) return "I couldn't find that button on this screen.";
    el.click();
    if (sc === "new_group" && intent.name) setTimeout(() => { const f = [...document.querySelectorAll('input[type="text"]')].find((i) => i.offsetParent && /group|name|subject/i.test((i.placeholder || "") + (i.id || "") + (i.name || ""))); if (f && !f.value) { f.value = intent.name; f.dispatchEvent(new Event("input", { bubbles: true })); } }, 350);
    return "";
  }
  function navigateNetChat(intent) {
    return new Promise((resolve) => closeAll(() => { goNetChat(intent).then((err) => { if (err) toast(err); resolve(); }, (e) => { toast("I couldn't open that: " + (e?.message || "something went wrong")); resolve(); }); }));
  }
  /* "open privacy settings", "new group", "linked devices"… are handled right here, instantly and without an AI call, so the Open card
     always appears (the AI is not needed to recognise a plain request to open something). Questions like "how do I open settings?" go to the AI. */
  const SET_PAGES = [[/^(profile|my profile|edit profile)$/, "profile"], [/^(account)$/, "account"], [/^(privacy|privacy and security)$/, "privacy"], [/^(notifications?)$/, "notifications"], [/^(appearance|themes?|look and feel|display)$/, "appearance"], [/^(storage|storage and data|data and storage|data)$/, "storage"], [/^(help|help centre|help center|support)$/, "help"], [/^(about)$/, "about"]];
  const SCREEN_WORDS = [[/^(channels?|discover channels)$/, "channels"], [/^(communit(y|ies))$/, "communities"], [/^(starred( messages)?)$/, "starred"], [/^(scheduled( messages)?)$/, "scheduled"], [/^(achievements?|trophies)$/, "achievements"], [/^(broadcasts?|broadcast lists?)$/, "broadcast"], [/^(linked devices?|devices)$/, "linked_devices"], [/^(my qr( code)?|qr code)$/, "my_qr"], [/^(scan( a)? qr( code)?|qr scanner)$/, "scan_qr"], [/^(sounds?|sound settings)$/, "sound_settings"], [/^(verification|verify( my account)?|get verified)$/, "verification"], [/^(add contact|add a contact|new contact)$/, "add_contact"], [/^(new group|a new group|group)$/, "new_group"]];
  function localNavigation(raw) {
    const text = String(raw || "").trim(), t = text.toLowerCase().replace(/[.!?]+$/g, "").replace(/\s+/g, " ");
    if (!t || t.length > 70) return null;
    const mk = (a) => [{ ...a, label: "Open", needsConfirm: false }];
    let m = /^(?:please |pls )?(?:can you |could you |would you |will you )?(?:please )?(?:create|start|make|new)\s+(?:a |an )?(?:new )?group(?:\s+(?:called|named|for)\s+(.+))?$/.exec(t);
    if (m) return mk({ type: "open_screen", args: { screen: "new_group", name: m[1] ? text.slice(text.toLowerCase().lastIndexOf(m[1])).slice(0, 60) : "" } });
    m = /^(?:please |pls )?(?:can you |could you |would you |will you )?(?:please )?(?:open|go to|goto|take me to|show me|launch|bring up|navigate to|i want to see|let me see)\s+(?:up )?(?:the |my |me the |me my |me )?(.+?)(?: (?:page|screen|section|menu|tab))?$/.exec(t);
    if (!m) return null; let target = m[1].trim(); const hasSetting = /\bsettings?\b/.test(target); target = target.replace(/ settings?$/, "").replace(/^settings? for /, "").trim();
    if (/^(settings?|netchat settings|app settings)$/.test(target) || (hasSetting && !target)) return mk({ type: "open_settings", args: { page: "" } });
    for (const [re, page] of SET_PAGES) if (re.test(target)) return mk({ type: "open_settings", args: { page } });
    if (hasSetting) { if (/^chats?$/.test(target)) return mk({ type: "open_settings", args: { page: "chats" } }); if (/^groups?$/.test(target)) return mk({ type: "open_settings", args: { page: "groups" } }); }
    for (const [re, screen] of SCREEN_WORDS) if (re.test(target)) return mk({ type: "open_screen", args: { screen } });
    return null;
  }
  async function executeActions(m) {
    const acts = m.actions?.length ? m.actions : [m.action], lines = []; let nav = false;
    for (const a of acts) {
      try { const r = await runOne(a); if (r === "NAV") nav = true; else if (/^(You|More)/.test(r)) lines.push(r); else lines.push(`✓ ${describe(a)}${r}`); }
      catch (err) { lines.push(`✗ ${describe(a)} — ${err.message || "something went wrong"}. Nothing was changed.`); }
    }
    m.actionDone = true; persist(); if (!S.open) return; replaceMsgEl(m); if (!nav) addMsg({ role: "system", text: lines.join("\n") });
  }
  async function vote(v, m, btn) {
    if (m.fb) return; m.fb = v; persist();
    btn.closest(".v-acts")?.querySelectorAll("button").forEach((b) => { if (b.dataset.act === "up" || b.dataset.act === "down") { b.disabled = true; if (b.dataset.act === v) b.classList.add("fb-on"); } });
    toast(v === "up" ? "Thanks for the feedback" : "Thanks — this will be reviewed");
    try {
      const msgs = conv()?.messages || [], idx = msgs.findIndex((x) => x.id === m.id), prevUser = msgs.slice(0, idx).reverse().find((x) => x.role === "user");
      await fetch(apiBase() + "/v1/feedback", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + await token() }, body: JSON.stringify({ vote: v, message: (prevUser?.text || "").slice(0, 1500), reply: (m.text || "").slice(0, 3000) }) });
    } catch {}
  }

  /* ---------------- sending ---------------- */
  function submit() {
    if (S.busy) return;
    const ta = $("#veraInput"), text = ta.value.trim(); if (!text && !S.att) return;
    const att = S.att; S.att = null; ta.value = ""; ta.style.height = "auto"; renderAtt();
    const m = addMsg({ role: "user", text: text || `Please look at ${att.name}.`, att: att ? { name: att.name, type: att.mimeType || "text/plain" } : null, thumb: att?.thumb || undefined });
    if (att) S.attCache.set(m.id, att);
    send(m.text, att);
  }
  async function send(text, att) {
    // Opening a place is handled on the phone: instant, works offline, and needs no AI call.
    const place = !att && window.netChatFindPlace?.(text);
    if (place) {
      addMsg({ role: "ai", text: `Opening ${place.name}…` });
      return closeAll(() => setTimeout(() => { try { place.open(); } catch (e) { toast(`I couldn't open ${place.name}. ${e?.message || ""}`); } }, 50));
    }
    const nav = !att && localNavigation(text);
    if (nav) return addMsg({ role: "ai", text: "Sure — tap the button to open it.", actions: nav });
    if (!apiBase()) return addMsg({ role: "ai", error: true, text: "Vera's server isn't connected yet. Ask the NetChat owner to finish the Cloudflare setup." });
    if (!navigator.onLine) return addMsg({ role: "ai", error: true, text: "You're offline. Please reconnect and try again." });
    S.busy = true; S.lastSend = { text, att }; syncSend(); stopSpeak();
    status(att ? (att.mimeType?.startsWith("image/") ? "Looking at your photo…" : "Reading your file…") : "Vera is thinking…");
    const c = conv(), history = c.messages.slice(0, -1).filter((m) => (m.role === "user" || m.role === "ai") && m.text && !m.error).slice(-12).map((m) => ({ role: m.role === "ai" ? "assistant" : "user", content: m.text }));
    S.ctl = new AbortController(); let timedOut = false; const tmo = setTimeout(() => { timedOut = true; S.ctl?.abort(); }, 90000);
    try {
      const idt = await token();
      const body = { message: text, history, requestId: rid(), context: netChatContext(), style: lengthPref() };
      if (att) body.attachment = att.text !== undefined ? { name: att.name, text: att.text } : { name: att.name, mimeType: att.mimeType, data: att.data };
      const r = await fetch(apiBase() + "/v1/chat", { method: "POST", signal: S.ctl.signal, headers: { "Content-Type": "application/json", Authorization: "Bearer " + idt }, body: JSON.stringify(body) });
      let j = {}; try { j = await r.json(); } catch {}
      status(""); if (j.usage) setUsage(j.usage);
      if (!r.ok) {
        if (r.status === 429 && j.code === "limit") { addMsg({ role: "ai", text: j.error }); refreshMe(); }
        else if (r.status === 401) addMsg({ role: "ai", error: true, text: "Your NetChat session needs to refresh. Please close and reopen Vera, or sign in again." });
        else addMsg({ role: "ai", error: r.status >= 500 || r.status === 429, text: j.error || `Vera hit a problem (${r.status}).` });
      } else {
        let m;
        if (j.kind === "image" && j.image) { const saved = await saveImage(j.image, text, c.id); m = addMsg({ role: "ai", text: j.text || "Here's your image.", imageId: saved.id }); imageCount(); }
        else m = addMsg({ role: "ai", text: j.text || "I couldn't produce a response this time.", sources: j.sources, notes: j.notes, actions: j.actions?.length ? j.actions : undefined, action: j.action || undefined });
        if (speakOn() || S.voiceMode) speak(m.text);
      }
    } catch (err) {
      status("");
      if (err.name === "AbortError" && timedOut) addMsg({ role: "ai", error: true, text: "Vera took too long to answer. Nothing was used from your allowance — please try again." });
      else if (err.name === "AbortError") addMsg({ role: "system", text: "Stopped." });
      else addMsg({ role: "ai", error: true, text: err.code === "auth" ? err.message : "I couldn't reach Vera's server. Check your connection and try again." });
    } finally { clearTimeout(tmo); S.busy = false; S.ctl = null; syncSend(); }
  }
  function stop() { S.ctl?.abort(); }

  /* ---------------- usage ---------------- */
  function setUsage(u) { S.usage = u; const el = $('[data-panel="settings"].open .v-usage'); if (el) el.innerHTML = usageHTML(); }
  async function refreshMe() {
    if (!apiBase() || !navigator.onLine) return;
    try { const r = await fetch(apiBase() + "/v1/me", { headers: { Authorization: "Bearer " + await token() } }); if (r.ok) { const j = await r.json(); S.usage = j.usage; S.limits = j.limits; S.staff = !!j.staff; } } catch {}
  }
  function usageHTML() {
    if (!S.usage || !S.limits) return `<p class="v-muted">Usage will appear once Vera is connected.</p>`;
    return Object.keys(FEATURE_LABEL).map((f) => {
      const lim = S.limits[f]; if (!lim) return ""; const used = S.usage[f]?.day || 0;
      if (lim.day <= 0) return `<div class="v-meter off"><span>${FEATURE_LABEL[f]}</span><em>Not available yet</em></div>`;
      const pct = Math.min(100, Math.round(used / lim.day * 100));
      return `<div class="v-meter"><span>${FEATURE_LABEL[f]}</span><em>${used} / ${lim.day} today</em><i><b style="width:${pct}%" class="${pct >= 100 ? "full" : ""}"></b></i></div>`;
    }).join("") + `<p class="v-muted">Daily allowances reset at midnight UTC. Monthly caps also apply.</p>`;
  }

  /* ---------------- files & photos ---------------- */
  const readB64 = (blob) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(",")[1] || ""); r.onerror = rej; r.readAsDataURL(blob); });
  async function downscale(file, max = 1600) {
    const bmp = await createImageBitmap(file).catch(() => null); if (!bmp) throw new Error("That image couldn't be opened.");
    const k = Math.min(1, max / Math.max(bmp.width, bmp.height)), cv = document.createElement("canvas"); cv.width = Math.round(bmp.width * k); cv.height = Math.round(bmp.height * k);
    const cx = cv.getContext("2d"); cx.fillStyle = "#fff"; cx.fillRect(0, 0, cv.width, cv.height); cx.drawImage(bmp, 0, 0, cv.width, cv.height); const url = cv.toDataURL("image/jpeg", 0.85);
    const tcv = document.createElement("canvas"); tcv.width = 240; tcv.height = Math.max(1, Math.round(240 * cv.height / cv.width)); tcv.getContext("2d").drawImage(cv, 0, 0, tcv.width, tcv.height);
    return { data: url.split(",")[1], thumb: tcv.toDataURL("image/jpeg", 0.65) };
  }
  async function unzip(buf, want) {
    const v = new DataView(buf), u8 = new Uint8Array(buf); let e = -1;
    for (let i = u8.length - 22; i >= Math.max(0, u8.length - 66000); i--) if (v.getUint32(i, true) === 0x06054b50) { e = i; break; }
    if (e < 0) throw new Error("That file isn't a valid Office document."); const n = v.getUint16(e + 10, true); let p = v.getUint32(e + 16, true); const out = {};
    for (let k = 0; k < n; k++) {
      const method = v.getUint16(p + 10, true), csize = v.getUint32(p + 20, true), nl = v.getUint16(p + 28, true), el = v.getUint16(p + 30, true), cl = v.getUint16(p + 32, true), off = v.getUint32(p + 42, true);
      const name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nl)); p += 46 + nl + el + cl;
      if (!want(name)) continue; const lh = off + 30 + v.getUint16(off + 26, true) + v.getUint16(off + 28, true); const raw = u8.subarray(lh, lh + csize);
      out[name] = method === 0 ? new TextDecoder().decode(raw) : await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).text();
    }
    return out;
  }
  const xmlText = (x, tag, sep) => [...x.matchAll(new RegExp(`<${tag}[^>]*>([^<]*)</${tag}>`, "g"))].map((m) => m[1]).join(sep).replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'");
  async function officeText(file) {
    const buf = await file.arrayBuffer(), ext = file.name.split(".").pop().toLowerCase();
    if (ext === "docx") { const f = await unzip(buf, (n) => n === "word/document.xml"); return (f["word/document.xml"] || "").split("</w:p>").map((p) => xmlText(p, "w:t", "")).join("\n"); }
    if (ext === "pptx") { const f = await unzip(buf, (n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)); return Object.keys(f).sort((a, b) => a.match(/\d+/)[0] - b.match(/\d+/)[0]).map((k, i) => `--- Slide ${i + 1} ---\n` + xmlText(f[k], "a:t", "\n")).join("\n"); }
    if (ext === "xlsx") {
      const f = await unzip(buf, (n) => n === "xl/sharedStrings.xml" || /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
      const ss = [...(f["xl/sharedStrings.xml"] || "").matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => xmlText(m[1], "t", ""));
      return Object.keys(f).filter((k) => k.startsWith("xl/worksheets")).map((k, i) => `--- Sheet ${i + 1} ---\n` + [...f[k].matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)].map((r) => [...r[1].matchAll(/<c([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)].map((c) => { const val = /<v>([^<]*)<\/v>/.exec(c[2] || "")?.[1] ?? ""; return /t="s"/.test(c[1]) ? ss[+val] ?? "" : val; }).join("\t")).join("\n")).join("\n");
    }
    throw new Error("Unsupported Office file.");
  }
  async function pickFile(file) {
    if (!file) return; const maxMB = S.limits?.upload_mb || 4;
    try {
      const ext = (file.name || "photo.jpg").split(".").pop().toLowerCase(), name = file.name || "photo.jpg";
      if (file.type.startsWith("image/")) { const d = await downscale(file); if (d.data.length * 0.75 > maxMB * 1048576) throw new Error(`Photos can be up to ${maxMB} MB.`); S.att = { name, mimeType: "image/jpeg", ...d }; }
      else if (file.size > maxMB * 1048576) throw new Error(`Files can be up to ${maxMB} MB.`);
      else if (ext === "pdf" || file.type === "application/pdf") S.att = { name, mimeType: "application/pdf", data: await readB64(file) };
      else if (["txt", "md", "csv"].includes(ext)) S.att = { name, text: (await file.text()).slice(0, 120000) };
      else if (["docx", "xlsx", "pptx"].includes(ext)) { const t = (await officeText(file)).trim(); if (!t) throw new Error("I couldn't find any text in that file."); S.att = { name, text: t.slice(0, 120000) }; }
      else throw new Error("I can read photos, PDF, TXT, CSV, DOCX, XLSX and PPTX files.");
      renderAtt(); syncSend(); $("#veraInput").focus();
    } catch (err) { S.att = null; renderAtt(); addMsg({ role: "system", text: err.message || "I couldn't read that file." }); }
  }
  function renderAtt() { const a = $("#veraAtt"); if (!a) return; a.hidden = !S.att; if (!S.att) { a.innerHTML = ""; return; } a.innerHTML = `${S.att.thumb ? `<img src="${esc(S.att.thumb)}" alt="">` : icon("description")}<span>${esc(S.att.name)}</span><button type="button" aria-label="Remove attachment">${icon("close")}</button>`; $("button", a).onclick = () => { S.att = null; renderAtt(); syncSend(); }; }

  /* ---------------- voice ---------------- */
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition; let rec = null, mr = null, mrStream = null, mrTimer = null, mrDiscard = false;
  function toggleMic() {
    if (S.listening) return stopMic();
    if (SR) return startSR();
    if (navigator.mediaDevices?.getUserMedia && window.MediaRecorder && apiBase()) return startRecording();
    toast("Voice typing isn't available in this view. Tap the microphone on your keyboard to dictate instead.");
  }
  function micState(on) { S.listening = on; $("#veraMic")?.classList.toggle("on", on); $("#veraMic")?.setAttribute("aria-label", on ? "Stop voice input" : "Voice input"); }
  function startSR() {
    rec = new SR(); rec.lang = navigator.language || "en-US"; rec.interimResults = true; rec.continuous = false;
    const base = $("#veraInput").value; rec.onresult = (e) => { const t = [...e.results].map((r) => r[0].transcript).join(""); $("#veraInput").value = (base ? base + " " : "") + t; $("#veraInput").dispatchEvent(new Event("input")); };
    rec.onend = () => { micState(false); if (S.voiceMode && $("#veraInput").value.trim()) submit(); }; rec.onerror = (e) => { micState(false); if (e.error === "not-allowed") toast("Microphone permission is off for NetChat."); };
    try { rec.start(); micState(true); } catch { toast("Couldn't start the microphone."); }
  }
  async function startRecording() {   // Android WebView has no speech recognition: record a short clip and let the server's Whisper transcribe it
    try { mrStream = await navigator.mediaDevices.getUserMedia({ audio: true }); } catch { return toast("Microphone permission is off for NetChat."); }
    const chunks = []; mrDiscard = false;
    try { mr = new MediaRecorder(mrStream); } catch { mrStream.getTracks().forEach((t) => t.stop()); return toast("This device can't record audio here."); }
    mr.ondataavailable = (e) => { if (e.data?.size) chunks.push(e.data); };
    mr.onstop = async () => {
      clearTimeout(mrTimer); mrStream?.getTracks().forEach((t) => t.stop()); micState(false);
      if (mrDiscard || !chunks.length) return;
      const blob = new Blob(chunks, { type: mr.mimeType || "audio/webm" });
      if (blob.size > 3 * 1048576) return toast("That recording is too long. Try a shorter one.");
      status("Turning your voice into text…"); $("#veraMic").disabled = true;
      try {
        const r = await fetch(apiBase() + "/v1/transcribe", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + await token() }, body: JSON.stringify({ audio: await readB64(blob) }) });
        const j = await r.json().catch(() => ({})); if (j.usage) setUsage(j.usage);
        if (!r.ok) toast(j.error || "Voice typing didn't work."); else if (!j.text) toast("I couldn't hear anything. Try again a bit closer to the microphone.");
        else { const ta = $("#veraInput"); ta.value = (ta.value ? ta.value + " " : "") + j.text; ta.dispatchEvent(new Event("input")); ta.focus(); }
      } catch { toast("Couldn't reach Vera's server for voice typing."); } finally { status(""); const mm = $("#veraMic"); if (mm) mm.disabled = false; }
    };
    mr.start(); micState(true); mrTimer = setTimeout(() => { if (mr?.state === "recording") mr.stop(); }, 45000);
  }
  function stopMic(discard) { try { rec?.stop(); } catch {} if (mr && mr.state === "recording") { mrDiscard = !!discard; try { mr.stop(); } catch {} } else micState(false); }
  function speak(text, force) {
    if (!("speechSynthesis" in window)) return force && toast("This device can't read aloud.");
    stopSpeak(); const u = new SpeechSynthesisUtterance(R().plain(text).slice(0, 1800)); u.lang = navigator.language || "en-US"; u.onend = () => { if (S.voiceMode && SR) toggleMic(); }; speechSynthesis.speak(u);
  }
  function stopSpeak() { try { speechSynthesis.cancel(); } catch {} }

  /* ---------------- Python (Pyodide) in a locked-down sandbox iframe: no storage, no NetChat session, network only to the CDN ---------------- */
  const PY_DOC = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src https://cdn.jsdelivr.net 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'; connect-src https://cdn.jsdelivr.net https://pypi.org https://files.pythonhosted.org;"><script src="https://cdn.jsdelivr.net/pyodide/v0.26.4/full/pyodide.js"></script><script>
let py; addEventListener('message', async (e) => { const { id, code } = e.data || {}; try { py = py || await loadPyodide(); let out = ''; py.setStdout({ batched: (s) => out += s + '\\n' }); py.setStderr({ batched: (s) => out += s + '\\n' }); const r = await py.runPythonAsync(code); parent.postMessage({ id, ok: true, out: out + (r !== undefined && r !== null ? String(r) : '') }, '*'); } catch (err) { parent.postMessage({ id, ok: false, out: String(err && err.message || err) }, '*'); } });
parent.postMessage({ ready: true }, '*');</script>`;
  function runPython(box) {
    const out = $(".vr-run-out", box), code = $("code", box).textContent; out.hidden = false; out.textContent = "Starting Python (first run downloads about 10 MB)…";
    const f = document.createElement("iframe"); f.setAttribute("sandbox", "allow-scripts"); f.style.display = "none"; f.srcdoc = PY_DOC; document.body.appendChild(f);
    const id = rid(); let finished = false; const finish = (t, ok) => { if (finished) return; finished = true; clearTimeout(timer); window.removeEventListener("message", onMsg); f.remove(); out.textContent = t || "(no output)"; out.classList.toggle("err", !ok); };
    const timer = setTimeout(() => finish("Stopped: the program took longer than 20 seconds.", false), 20000);
    const onMsg = (e) => { if (e.source !== f.contentWindow) return; if (e.data?.ready) f.contentWindow.postMessage({ id, code }, "*"); else if (e.data?.id === id) finish(e.data.out, e.data.ok); };
    window.addEventListener("message", onMsg);
  }

  /* ---------------- panels (settings / images / viewer) ---------------- */
  function openPanel(name, html) { const p = $(`[data-panel="${name}"]`); p.innerHTML = html; p.classList.add("open"); p.setAttribute("aria-hidden", "false"); if (!S.layers.includes(name)) pushLayer(name); $("[data-back]", p)?.addEventListener("click", back); return p; }
  const phead = (t, sub, extra = "") => `<header class="v-phead"><button class="v-ib" data-back aria-label="Back">${icon("arrow_back")}</button><div><b>${esc(t)}</b>${sub ? `<small>${esc(sub)}</small>` : ""}</div>${extra}</header>`;

  async function openImages() {
    const p = openPanel("images", `${phead("My images", "Created by Vera · stored on this device")}<div class="v-pbody"><p class="v-muted v-center">Loading…</p></div>`);
    let list = []; try { list = await idb.all(uid()); } catch { /* private mode */ }
    const body = $(".v-pbody", p);
    if (!list.length) { body.innerHTML = `<div class="v-empty-big">${icon("photo_library")}<b>No images yet</b><p>Ask Vera to “create an image of…” and it will be saved here.</p></div>`; return; }
    body.innerHTML = `<div class="v-grid">${list.map((r) => `<button type="button" class="v-tile" data-id="${r.id}" aria-label="${esc(r.prompt || "Image")}"><img src="${esc(r.dataUrl)}" alt=""></button>`).join("")}</div>`;
    $$(".v-tile", body).forEach((b) => b.onclick = () => openViewer(list.find((r) => r.id === b.dataset.id)));
  }
  function openViewer(r) {
    if (!r) return;
    const p = openPanel("viewer", `${phead("", "", `<span class="v-grow"></span><button class="v-ib" data-share aria-label="Share">${icon("share")}</button><button class="v-ib" data-save aria-label="Save">${icon("download")}</button><button class="v-ib danger" data-del aria-label="Delete">${icon("delete")}</button>`)}<div class="v-vbody"><img src="${esc(r.dataUrl)}" alt="${esc(r.prompt)}"><p>${esc(r.prompt)}</p><small>${new Date(r.time).toLocaleString()}</small></div>`);
    $("[data-save]", p).onclick = () => saveBlob(r.dataUrl); $("[data-share]", p).onclick = () => shareImage(r.dataUrl);
    $("[data-del]", p).onclick = async () => { if (!(await ask({ title: "Delete this image?", body: "It will be removed from this device.", ok: "Delete", danger: true }))) return; try { await idb.del(r.id); } catch {} S.imgCache.delete(r.id); back(); openImages(); imageCount(); };
  }
  const toBlob = async (url) => (await fetch(url)).blob();
  async function saveBlob(url) { const a = document.createElement("a"); a.href = url; a.download = "vera-image.jpg"; document.body.appendChild(a); a.click(); a.remove(); toast("Saved to your downloads"); }
  async function shareImage(url) {
    try { const f = new File([await toBlob(url)], "vera-image.jpg", { type: "image/jpeg" }); if (navigator.canShare?.({ files: [f] })) return await navigator.share({ files: [f], title: "Image by Vera" }); } catch (e) { if (e?.name === "AbortError") return; }
    saveBlob(url);
  }
  async function imageAction(act, fig) {
    const id = fig?.dataset.img, url = id ? await imageUrl(id) : $("img", fig)?.src; if (!url) return toast("That image isn't available.");
    if (act === "save") saveBlob(url); else if (act === "share") shareImage(url); else if (act === "gallery") openImages();
  }

  function openSettings() {
    refreshMe().then(() => { const el = $('[data-panel="settings"] .v-usage'); if (el) el.innerHTML = usageHTML(); });
    const d = userData(), u = window.netChatAuthUser, photo = d.profileImage || u?.photoURL || "default-avatar.png", len = lengthPref();
    const sw = (id, label, sub, on) => `<label class="v-row"><span class="v-rt"><b>${label}</b><small>${sub}</small></span><span class="v-switch"><input id="${id}" type="checkbox" ${on ? "checked" : ""}><i></i></span></label>`;
    const p = openPanel("settings", `${phead("Vera settings", "Make Vera yours")}<div class="v-pbody">
      <div class="v-profilecard"><img src="${esc(photo)}" alt="" onerror="this.src='default-avatar.png'"><div><b>${esc(d.userFullname || u?.displayName || "NetChat user")}</b><small>${esc(d.netChatID ? "NetChat ID · " + d.netChatID : u?.email || "")}</small></div></div>
      <div class="v-sec">Your allowance</div><div class="v-usage">${usageHTML()}</div>
      <div class="v-sec">Answers</div>
      <div class="v-row col"><span class="v-rt"><b>Answer length</b><small>How much detail Vera gives by default</small></span><div class="v-seg" role="radiogroup" aria-label="Answer length">${[["short", "Short"], ["balanced", "Balanced"], ["detailed", "Detailed"]].map(([k, l]) => `<button type="button" role="radio" aria-checked="${len === k}" class="${len === k ? "on" : ""}" data-len="${k}">${l}</button>`).join("")}</div></div>
      ${sw("vsSpeak", "Read replies aloud", "Uses your phone's own voice", speakOn())}
      ${SR ? sw("vsVoice", "Voice conversation", "Vera listens after speaking", S.voiceMode) : ""}
      <div class="v-sec">Your data</div>
      <div class="v-card">Vera sends your message, recent turns of this chat and any file you attach to an outside AI service to answer. Services are chosen automatically and may change. Don't share passwords. Chats and images are kept only on this device.</div>
      <button class="v-row danger" id="vsClear"><span class="v-rt"><b>Delete all chats</b><small>Removes them from this device</small></span></button>
      <button class="v-row danger" id="vsClearImg"><span class="v-rt"><b>Delete all saved images</b><small>Removes Vera's images from this device</small></span></button>
      ${S.staff ? `<div class="v-sec">Staff</div><a class="v-row" href="admin.html#/vera"><span class="v-rt"><b>Vera control panel</b><small>Providers, limits and errors are managed in the Admin dashboard</small></span>${icon("open_in_new")}</a>` : ""}
    </div>`);
    $$("[data-len]", p).forEach((b) => b.onclick = () => { savePrefs({ length: b.dataset.len }); $$("[data-len]", p).forEach((x) => { x.classList.toggle("on", x === b); x.setAttribute("aria-checked", String(x === b)); }); });
    $("#vsSpeak").onchange = (e) => { savePrefs({ speak: e.target.checked }); if (!e.target.checked) stopSpeak(); };
    $("#vsVoice")?.addEventListener("change", (e) => { S.voiceMode = e.target.checked; if (S.voiceMode) { savePrefs({ speak: true }); $("#vsSpeak").checked = true; } });
    $("#vsClear").onclick = async () => { if (!(await ask({ title: "Delete all chats?", body: "This removes every Vera chat from this device.", ok: "Delete all", danger: true }))) return; S.convs = []; S.cur = null; newConv(); persist(); renderAll(); renderHistory(); toast("Chats deleted"); };
    $("#vsClearImg").onclick = async () => { if (!(await ask({ title: "Delete all images?", body: "Images Vera created will be removed from this device.", ok: "Delete all", danger: true }))) return; try { await idb.clear(uid()); } catch {} S.imgCache.clear(); imageCount(); toast("Images deleted"); };
  }

  /* ---------------- start-up ---------------- */
  const warm = () => { try { if (document.body && !$("#veraModal")) shell(); } catch {} };
  (window.requestIdleCallback || ((f) => setTimeout(f, 1200)))(warm);
  try { const u = new URL(location.href); if (u.searchParams.get("vera")) { u.searchParams.delete("vera"); history.replaceState(history.state, "", u.pathname + (u.search || "") + u.hash); setTimeout(() => open({}), 400); } } catch {}
})();
